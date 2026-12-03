# SendTextOffline - Windows Native WinRT BLE GATT Server
# Zero external dependencies - uses Windows 10/11 built-in WinRT Bluetooth APIs
# Communicates with Node.js host via NDJSON lines on stdout

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.Runtime.WindowsRuntime

$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and
    $_.GetParameters().Count -eq 1 -and
    $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]

function Await-WinRt($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(-1) | Out-Null
    return $netTask.Result
}

function Emit-Json($Obj) {
    $json = $Obj | ConvertTo-Json -Compress -Depth 6
    [Console]::Out.WriteLine($json)
    [Console]::Out.Flush()
}

# Load required WinRT types
[Windows.Devices.Bluetooth.BluetoothAdapter, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattServiceProvider, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattServiceProviderResult, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattServiceProviderAdvertisingParameters, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattLocalCharacteristicParameters, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattLocalCharacteristicResult, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattProtectionLevel, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattWriteRequest, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Devices.Bluetooth.GenericAttributeProfile.GattWriteOption, Windows.Devices.Bluetooth, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataReader, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null
[Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType = WindowsRuntime] | Out-Null

$SERVICE_UUID = [Guid]::Parse('6e400001-b5a3-f393-e0a9-e50e24dcca9e')
$RX_CHAR_UUID = [Guid]::Parse('6e400002-b5a3-f393-e0a9-e50e24dcca9e')
$TX_CHAR_UUID = [Guid]::Parse('6e400003-b5a3-f393-e0a9-e50e24dcca9e')

$deviceName = $env:COMPUTERNAME
if ([string]::IsNullOrWhiteSpace($deviceName)) {
    $deviceName = 'SendText-PC'
}

try {
    $adapter = Await-WinRt ([Windows.Devices.Bluetooth.BluetoothAdapter]::GetDefaultAsync()) ([Windows.Devices.Bluetooth.BluetoothAdapter])
    if ($null -eq $adapter) {
        Emit-Json @{
            type = 'status'
            status = 'NO_ADAPTER'
            deviceName = $deviceName
            message = 'Khong tim thay phan cung Bluetooth tren may tinh.'
        }
        exit 0
    }

    if (-not $adapter.IsLowEnergySupported -or -not $adapter.IsPeripheralRoleSupported) {
        Emit-Json @{
            type = 'status'
            status = 'UNSUPPORTED'
            deviceName = $deviceName
            message = 'Card Bluetooth khong ho tro che do BLE Peripheral.'
        }
        exit 0
    }

    $providerResult = Await-WinRt ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattServiceProvider]::CreateAsync($SERVICE_UUID)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattServiceProviderResult])

    if ($providerResult.Error.ToString() -ne 'Success' -or $null -eq $providerResult.ServiceProvider) {
        $errCode = $providerResult.Error.ToString()
        $friendly = if ($errCode -eq 'RadioNotAvailable') {
            'Bluetooth tren Windows dang TAT. Hay bat Bluetooth trong Settings roi nhan Thu lai.'
        } else {
            "Khong the khoi tao BLE Service ($errCode)."
        }
        Emit-Json @{
            type = 'status'
            status = 'BLUETOOTH_OFF'
            errorCode = $errCode
            deviceName = $deviceName
            message = $friendly
        }
        exit 0
    }

    $serviceProvider = $providerResult.ServiceProvider
    $localService = $serviceProvider.Service

    # Create RX characteristic (iPhone writes chunks here)
    $rxParams = New-Object Windows.Devices.Bluetooth.GenericAttributeProfile.GattLocalCharacteristicParameters
    $rxParams.CharacteristicProperties = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties]::Write -bor [Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties]::WriteWithoutResponse
    $rxParams.WriteProtectionLevel = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattProtectionLevel]::Plain
    $rxParams.UserDescription = 'SendTextOffline RX'

    $rxResult = Await-WinRt ($localService.CreateCharacteristicAsync($RX_CHAR_UUID, $rxParams)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattLocalCharacteristicResult])
    if ($rxResult.Error.ToString() -ne 'Success') {
        throw "Failed to create RX characteristic: $($rxResult.Error)"
    }
    $rxChar = $rxResult.Characteristic

    # Create TX characteristic (Laptop notifies ACK/NACK back to iPhone)
    $txParams = New-Object Windows.Devices.Bluetooth.GenericAttributeProfile.GattLocalCharacteristicParameters
    $txParams.CharacteristicProperties = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties]::Notify -bor [Windows.Devices.Bluetooth.GenericAttributeProfile.GattCharacteristicProperties]::Read
    $txParams.ReadProtectionLevel = [Windows.Devices.Bluetooth.GenericAttributeProfile.GattProtectionLevel]::Plain
    $txParams.UserDescription = 'SendTextOffline TX'

    $txResult = Await-WinRt ($localService.CreateCharacteristicAsync($TX_CHAR_UUID, $txParams)) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattLocalCharacteristicResult])
    if ($txResult.Error.ToString() -ne 'Success') {
        throw "Failed to create TX characteristic: $($txResult.Error)"
    }
    $txChar = $txResult.Characteristic

    # Register WriteRequested event using PowerShell event queue
    $writeSub = Register-ObjectEvent -InputObject $rxChar -EventName WriteRequested -SourceIdentifier 'BleWriteRequested'

    # Start BLE advertising
    $advParams = New-Object Windows.Devices.Bluetooth.GenericAttributeProfile.GattServiceProviderAdvertisingParameters
    $advParams.IsDiscoverable = $true
    $advParams.IsConnectable = $true
    $serviceProvider.StartAdvertising($advParams)

    Emit-Json @{
        type = 'status'
        status = 'ADVERTISING'
        deviceName = $deviceName
        serviceUuid = $SERVICE_UUID.ToString()
        message = "Dang phat Bluetooth BLE ($deviceName). San sang nhan text tu iPhone."
    }

    # Main event loop
    while ($true) {
        $evt = Wait-Event -SourceIdentifier 'BleWriteRequested' -Timeout 2
        if ($null -ne $evt) {
            try {
                $eventArgs = $evt.SourceEventArgs
                $deferral = $eventArgs.GetDeferral()
                try {
                    $request = Await-WinRt ($eventArgs.GetRequestAsync()) ([Windows.Devices.Bluetooth.GenericAttributeProfile.GattWriteRequest])
                    if ($null -ne $request) {
                        $reader = [Windows.Storage.Streams.DataReader]::FromBuffer($request.Value)
                        $len = [int]$request.Value.Length
                        $bytes = New-Object byte[] $len
                        if ($len -gt 0) {
                            $reader.ReadBytes($bytes)
                        }
                        $b64 = [Convert]::ToBase64String($bytes)

                        if ($request.Option -eq [Windows.Devices.Bluetooth.GenericAttributeProfile.GattWriteOption]::WriteWithResponse) {
                            $request.Respond()
                        }

                        Emit-Json @{
                            type = 'packet'
                            data = $b64
                            length = $len
                        }
                    }
                } finally {
                    $deferral.Complete()
                }
            } catch {
                Emit-Json @{
                    type = 'error'
                    message = "Loi xu ly goi tin BLE: $($_.Exception.Message)"
                }
            } finally {
                Remove-Event -EventIdentifier $evt.EventIdentifier -ErrorAction SilentlyContinue
            }
        }
    }
} catch {
    Emit-Json @{
        type = 'status'
        status = 'ERROR'
        deviceName = $deviceName
        message = "Loi BLE Server: $($_.Exception.Message)"
    }
    exit 1
} finally {
    if ($null -ne $writeSub) {
        Unregister-Event -SourceIdentifier 'BleWriteRequested' -ErrorAction SilentlyContinue
    }
    if ($null -ne $serviceProvider) {
        try { $serviceProvider.StopAdvertising() } catch {}
    }
}
