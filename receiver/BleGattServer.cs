using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Windows.Foundation;
using Windows.Devices.Bluetooth;
using Windows.Devices.Bluetooth.GenericAttributeProfile;
using Windows.Devices.Radios;
using Windows.Storage.Streams;

namespace SendTextOffline
{
    internal static class BleGattServerProgram
    {
        private static readonly Guid ServiceUuid = new Guid("6e400001-b5a3-f393-e0a9-e50e24dcca9e");
        private static readonly Guid RxCharUuid = new Guid("6e400002-b5a3-f393-e0a9-e50e24dcca9e");
        private static readonly Guid TxCharUuid = new Guid("6e400003-b5a3-f393-e0a9-e50e24dcca9e");

        private static readonly object StdoutLock = new object();
        private static readonly object ServiceLock = new object();
        private static readonly SemaphoreSlim LifecycleGate = new SemaphoreSlim(1, 1);

        private static GattServiceProvider _serviceProvider;
        private static GattLocalCharacteristic _rxChar;
        private static GattLocalCharacteristic _txChar;
        private static Radio _radio;
        private static readonly HashSet<GattSession> TrackedSessions = new HashSet<GattSession>();
        private static int _lastReportedClients = -1;
        private static string _deviceName = "SendText-PC";
        private static volatile bool _shuttingDown = false;
        private static readonly ManualResetEventSlim ExitEvent = new ManualResetEventSlim(false);

        private static Task<T> AwaitOp<T>(IAsyncOperation<T> op)
        {
            var tcs = new TaskCompletionSource<T>();
            op.Completed = (info, status) =>
            {
                if (status == AsyncStatus.Completed)
                {
                    try { tcs.TrySetResult(info.GetResults()); }
                    catch (Exception ex) { tcs.TrySetException(ex); }
                }
                else if (status == AsyncStatus.Error)
                {
                    tcs.TrySetException(info.ErrorCode ?? new Exception("WinRT IAsyncOperation error"));
                }
                else
                {
                    tcs.TrySetCanceled();
                }
            };
            return tcs.Task;
        }

        private static string JsonEscape(string value)
        {
            if (value == null) return "";
            var sb = new StringBuilder(value.Length + 16);
            foreach (char c in value)
            {
                switch (c)
                {
                    case '\\': sb.Append("\\\\"); break;
                    case '"': sb.Append("\\\""); break;
                    case '\n': sb.Append("\\n"); break;
                    case '\r': sb.Append("\\r"); break;
                    case '\t': sb.Append("\\t"); break;
                    default:
                        if (c < 0x20)
                        {
                            sb.AppendFormat("\\u{0:x4}", (int)c);
                        }
                        else
                        {
                            sb.Append(c);
                        }
                        break;
                }
            }
            return sb.ToString();
        }

        private static void EmitRawJson(string json)
        {
            lock (StdoutLock)
            {
                Console.Out.WriteLine(json);
                Console.Out.Flush();
            }
        }

        private static void EmitStatus(string status, string message, int connectedClients = 0)
        {
            string json = string.Format(
                "{{\"type\":\"status\",\"status\":\"{0}\",\"deviceName\":\"{1}\",\"serviceUuid\":\"{2}\",\"connectedClients\":{3},\"message\":\"{4}\"}}",
                JsonEscape(status),
                JsonEscape(_deviceName),
                JsonEscape(ServiceUuid.ToString()),
                connectedClients,
                JsonEscape(message)
            );
            EmitRawJson(json);
        }

        private static void EmitPacket(byte[] bytes)
        {
            string b64 = Convert.ToBase64String(bytes);
            string json = string.Format(
                "{{\"type\":\"packet\",\"data\":\"{0}\",\"length\":{1}}}",
                b64,
                bytes.Length
            );
            EmitRawJson(json);
        }

        private static void EmitClients(int count)
        {
            string json = string.Format("{{\"type\":\"clients\",\"count\":{0}}}", count);
            EmitRawJson(json);
        }

        private static void EmitError(string message)
        {
            string json = string.Format("{{\"type\":\"error\",\"message\":\"{0}\"}}", JsonEscape(message));
            EmitRawJson(json);
        }

        private static void ClearTrackedSessions()
        {
            foreach (var session in TrackedSessions)
            {
                try { session.SessionStatusChanged -= OnSessionStatusChanged; } catch { }
            }
            TrackedSessions.Clear();
            _lastReportedClients = 0;
        }

        private static int CountActiveClientsLocked()
        {
            if (_txChar == null || _txChar.SubscribedClients == null) return 0;
            int active = 0;
            foreach (var client in _txChar.SubscribedClients)
            {
                try
                {
                    if (client.Session != null && client.Session.SessionStatus == GattSessionStatus.Active)
                    {
                        active++;
                    }
                }
                catch { }
            }
            return active;
        }

        private static void SyncSubscribedSessions()
        {
            int activeCount = 0;
            lock (ServiceLock)
            {
                if (_txChar != null && _txChar.SubscribedClients != null)
                {
                    var currentSet = new HashSet<GattSession>();
                    foreach (var client in _txChar.SubscribedClients)
                    {
                        if (client.Session == null) continue;
                        currentSet.Add(client.Session);
                        if (!TrackedSessions.Contains(client.Session))
                        {
                            client.Session.SessionStatusChanged += OnSessionStatusChanged;
                            TrackedSessions.Add(client.Session);
                        }
                    }

                    // Detach listeners from sessions no longer in SubscribedClients
                    var toRemove = new List<GattSession>();
                    foreach (var oldSession in TrackedSessions)
                    {
                        if (!currentSet.Contains(oldSession))
                        {
                            try { oldSession.SessionStatusChanged -= OnSessionStatusChanged; } catch { }
                            toRemove.Add(oldSession);
                        }
                    }
                    foreach (var rem in toRemove)
                    {
                        TrackedSessions.Remove(rem);
                    }
                }
                else
                {
                    ClearTrackedSessions();
                }

                activeCount = CountActiveClientsLocked();
            }

            if (activeCount != _lastReportedClients)
            {
                _lastReportedClients = activeCount;
                EmitClients(activeCount);
            }
        }

        private static void StopCurrentProvider()
        {
            lock (ServiceLock)
            {
                ClearTrackedSessions();
                if (_rxChar != null)
                {
                    try { _rxChar.WriteRequested -= OnWriteRequested; } catch { }
                    _rxChar = null;
                }
                if (_txChar != null)
                {
                    try { _txChar.ReadRequested -= OnTxReadRequested; } catch { }
                    try { _txChar.SubscribedClientsChanged -= OnSubscribedClientsChanged; } catch { }
                    _txChar = null;
                }
                if (_serviceProvider != null)
                {
                    try { _serviceProvider.AdvertisementStatusChanged -= OnAdvertisementStatusChanged; } catch { }
                    try { _serviceProvider.StopAdvertising(); } catch { }
                    _serviceProvider = null;
                }
            }
        }

        private static async Task StartGattServiceAsync()
        {
            if (_shuttingDown) return;
            await LifecycleGate.WaitAsync();
            try
            {
                if (_shuttingDown) return;
                StopCurrentProvider();

                var providerResult = await AwaitOp(GattServiceProvider.CreateAsync(ServiceUuid));
                if (providerResult.Error != BluetoothError.Success || providerResult.ServiceProvider == null)
                {
                    string errCode = providerResult.Error.ToString();
                    string friendly = providerResult.Error == BluetoothError.RadioNotAvailable
                        ? "Bluetooth trên Windows đang TẮT. Hãy bật Bluetooth trong Settings (sẽ tự động kết nối ngay)."
                        : "Không thể khởi tạo dịch vụ BLE (" + errCode + ").";
                    EmitStatus("BLUETOOTH_OFF", friendly, 0);
                    return;
                }

                var provider = providerResult.ServiceProvider;
                var localService = provider.Service;

                var rxParams = new GattLocalCharacteristicParameters
                {
                    CharacteristicProperties = GattCharacteristicProperties.Write | GattCharacteristicProperties.WriteWithoutResponse,
                    WriteProtectionLevel = GattProtectionLevel.Plain,
                    UserDescription = "SendTextOffline RX"
                };

                var rxResult = await AwaitOp(localService.CreateCharacteristicAsync(RxCharUuid, rxParams));
                if (rxResult.Error != BluetoothError.Success || rxResult.Characteristic == null)
                {
                    EmitStatus("ERROR", "Không thể tạo RX Characteristic (" + rxResult.Error + ").", 0);
                    return;
                }

                var txParams = new GattLocalCharacteristicParameters
                {
                    CharacteristicProperties = GattCharacteristicProperties.Notify | GattCharacteristicProperties.Read,
                    ReadProtectionLevel = GattProtectionLevel.Plain,
                    UserDescription = "SendTextOffline TX"
                };

                var txResult = await AwaitOp(localService.CreateCharacteristicAsync(TxCharUuid, txParams));
                if (txResult.Error != BluetoothError.Success || txResult.Characteristic == null)
                {
                    EmitStatus("ERROR", "Không thể tạo TX Characteristic (" + txResult.Error + ").", 0);
                    return;
                }

                lock (ServiceLock)
                {
                    _serviceProvider = provider;
                    _rxChar = rxResult.Characteristic;
                    _txChar = txResult.Characteristic;

                    _rxChar.WriteRequested += OnWriteRequested;
                    _txChar.ReadRequested += OnTxReadRequested;
                    _txChar.SubscribedClientsChanged += OnSubscribedClientsChanged;
                    _serviceProvider.AdvertisementStatusChanged += OnAdvertisementStatusChanged;
                }

                var advParams = new GattServiceProviderAdvertisingParameters
                {
                    IsDiscoverable = true,
                    IsConnectable = true
                };
                provider.StartAdvertising(advParams);

                EmitStatus(
                    "ADVERTISING",
                    "Đang phát Bluetooth BLE (" + _deviceName + "). Sẵn sàng nhận text từ điện thoại.",
                    0
                );
            }
            catch (Exception ex)
            {
                EmitStatus("ERROR", "Lỗi khởi động BLE GATT Server: " + ex.Message, 0);
            }
            finally
            {
                LifecycleGate.Release();
            }
        }

        private static async void OnWriteRequested(GattLocalCharacteristic sender, GattWriteRequestedEventArgs args)
        {
            // CRITICAL: Acquire deferral synchronously before any await
            var deferral = args.GetDeferral();
            try
            {
                var request = await AwaitOp(args.GetRequestAsync());
                if (request == null) return;

                byte[] bytes = new byte[request.Value.Length];
                if (bytes.Length > 0)
                {
                    using (var reader = DataReader.FromBuffer(request.Value))
                    {
                        reader.ReadBytes(bytes);
                    }
                }

                if (request.Option == GattWriteOption.WriteWithResponse)
                {
                    request.Respond();
                }

                EmitPacket(bytes);
            }
            catch (Exception ex)
            {
                EmitError("Lỗi nhận gói tin BLE: " + ex.Message);
            }
            finally
            {
                deferral.Complete();
            }
        }

        private static async void OnTxReadRequested(GattLocalCharacteristic sender, GattReadRequestedEventArgs args)
        {
            var deferral = args.GetDeferral();
            try
            {
                var request = await AwaitOp(args.GetRequestAsync());
                if (request == null) return;

                using (var writer = new DataWriter())
                {
                    writer.WriteByte(0x01); // Protocol version 1 ready
                    request.RespondWithValue(writer.DetachBuffer());
                }
            }
            catch
            {
                // Ignore transient read errors
            }
            finally
            {
                deferral.Complete();
            }
        }

        private static void OnSubscribedClientsChanged(GattLocalCharacteristic sender, object args)
        {
            try
            {
                SyncSubscribedSessions();
            }
            catch
            {
                // Ignore
            }
        }

        private static void OnSessionStatusChanged(GattSession sender, GattSessionStatusChangedEventArgs args)
        {
            try
            {
                SyncSubscribedSessions();
            }
            catch
            {
                // Ignore
            }
        }

        private static void OnAdvertisementStatusChanged(GattServiceProvider sender, GattServiceProviderAdvertisementStatusChangedEventArgs args)
        {
            if (_shuttingDown) return;
            var status = args.Status;
            if (status == GattServiceProviderAdvertisementStatus.Started)
            {
                int clients = 0;
                lock (ServiceLock)
                {
                    clients = CountActiveClientsLocked();
                }
                _lastReportedClients = clients;
                EmitStatus("ADVERTISING", "Đang phát Bluetooth BLE (" + _deviceName + "). Sẵn sàng nhận text từ điện thoại.", clients);
            }
            else if (status == GattServiceProviderAdvertisementStatus.Aborted ||
                     (status == GattServiceProviderAdvertisementStatus.Stopped && args.Error != BluetoothError.Success))
            {
                // Only treat as BLUETOOTH_OFF when actually aborted or failed with an error;
                // Windows normally fires Stopped(Success) when a device connects or during normal transitions.
                if (_radio != null && _radio.State == RadioState.On && args.Error == BluetoothError.Success)
                {
                    return;
                }
                EmitStatus("BLUETOOTH_OFF", "Quảng bá Bluetooth BLE đã dừng (" + args.Error + "). Hãy kiểm tra Bluetooth trên Windows.", 0);
            }
        }

        private static async void OnRadioStateChanged(Radio sender, object args)
        {
            if (_shuttingDown) return;
            if (sender.State == RadioState.On)
            {
                await Task.Delay(350);
                await StartGattServiceAsync();
            }
            else
            {
                await LifecycleGate.WaitAsync();
                try
                {
                    StopCurrentProvider();
                    EmitStatus("BLUETOOTH_OFF", "Bluetooth trên Windows vừa bị TẮT. Bật lại Bluetooth để tiếp tục nhận text.", 0);
                }
                finally
                {
                    LifecycleGate.Release();
                }
            }
        }

        private static async Task SendNotifyBase64Async(string base64)
        {
            GattLocalCharacteristic tx;
            int activeCount;
            lock (ServiceLock)
            {
                tx = _txChar;
                activeCount = CountActiveClientsLocked();
            }
            if (tx == null || activeCount == 0) return;
            try
            {
                byte[] bytes = Convert.FromBase64String(base64);
                using (var writer = new DataWriter())
                {
                    writer.WriteBytes(bytes);
                    await AwaitOp(tx.NotifyValueAsync(writer.DetachBuffer()));
                }
            }
            catch (Exception ex)
            {
                EmitError("Không gửi được phản hồi ACK qua BLE: " + ex.Message);
            }
        }

        private static void StartSessionPollLoop()
        {
            Task.Run(async () =>
            {
                while (!_shuttingDown)
                {
                    await Task.Delay(2000);
                    if (_shuttingDown) break;
                    try
                    {
                        SyncSubscribedSessions();
                    }
                    catch { }
                }
            });
        }

        private static void StartStdinCommandLoop()
        {
            Task.Run(async () =>
            {
                try
                {
                    string line;
                    while (!_shuttingDown && (line = Console.In.ReadLine()) != null)
                    {
                        string trimmed = line.Trim();
                        if (trimmed.Length == 0) continue;

                        if (trimmed == "RESTART")
                        {
                            await StartGattServiceAsync();
                        }
                        else if (trimmed == "QUIT")
                        {
                            _shuttingDown = true;
                            ExitEvent.Set();
                            break;
                        }
                        else if (trimmed.StartsWith("NOTIFY:", StringComparison.Ordinal))
                        {
                            string b64 = trimmed.Substring("NOTIFY:".Length).Trim();
                            if (b64.Length > 0)
                            {
                                await SendNotifyBase64Async(b64);
                            }
                        }
                    }
                }
                catch
                {
                    // Parent closed stdin -> exit cleanly
                }
                finally
                {
                    _shuttingDown = true;
                    ExitEvent.Set();
                }
            });
        }

        private static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            Console.InputEncoding = Encoding.UTF8;

            string computerName = Environment.MachineName;
            if (!string.IsNullOrWhiteSpace(computerName))
            {
                _deviceName = computerName;
            }

            Console.CancelKeyPress += (s, e) =>
            {
                e.Cancel = true;
                _shuttingDown = true;
                ExitEvent.Set();
            };

            try
            {
                var adapter = AwaitOp(BluetoothAdapter.GetDefaultAsync()).GetAwaiter().GetResult();
                if (adapter == null)
                {
                    EmitStatus("NO_ADAPTER", "Không tìm thấy phần cứng Bluetooth trên máy tính.", 0);
                    return 0;
                }

                if (!adapter.IsLowEnergySupported || !adapter.IsPeripheralRoleSupported)
                {
                    EmitStatus("UNSUPPORTED", "Card Bluetooth không hỗ trợ chế độ BLE Peripheral.", 0);
                    return 0;
                }

                _radio = AwaitOp(adapter.GetRadioAsync()).GetAwaiter().GetResult();
                if (_radio != null)
                {
                    _radio.StateChanged += OnRadioStateChanged;
                }

                StartStdinCommandLoop();
                StartSessionPollLoop();

                if (_radio != null && _radio.State != RadioState.On)
                {
                    EmitStatus("BLUETOOTH_OFF", "Bluetooth trên Windows đang TẮT. Hãy bật Bluetooth trong Settings (tự động nhận ngay khi bật).", 0);
                }
                else
                {
                    StartGattServiceAsync().GetAwaiter().GetResult();
                }

                ExitEvent.Wait();
                return 0;
            }
            catch (Exception ex)
            {
                EmitStatus("ERROR", "Lỗi BLE Server: " + ex.Message, 0);
                return 1;
            }
            finally
            {
                _shuttingDown = true;
                if (_radio != null)
                {
                    try { _radio.StateChanged -= OnRadioStateChanged; } catch { }
                }
                StopCurrentProvider();
            }
        }
    }
}
