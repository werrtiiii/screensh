# Test the built helper with disposable HKCU metadata and links outside shell folders.
$ErrorActionPreference = 'Stop'
$app = (Resolve-Path "$PSScriptRoot\..\..").Path
$build = (Get-Content -Raw "$app\package.json" | ConvertFrom-Json).build
if ($build.productName -cne 'ScreenSh' -or $build.nsis.shortcutName -cne 'Nook' -or
    $build.nsis.uninstallDisplayName -cne 'Nook ${version}') { throw 'Unexpected NSIS names' }
$platform = [Reflection.Assembly]::LoadFile("$app\res\screensh-platform.exe").GetType('ScreenSh.Windows.Platform')
$migrate = $platform.GetMethod('MigrateShortcuts', [Reflection.BindingFlags]'NonPublic,Static')
$sync = $platform.GetMethod('UpdateUninstallEntry', [Reflection.BindingFlags]'NonPublic,Static')
$id = 'NookTest-' + [Guid]::NewGuid()
$root = [IO.Path]::Combine([IO.Path]::GetTempPath(), $id)
$folders = [string[]]@("$root\Programs", "$root\Desktop")
$shell = New-Object -ComObject WScript.Shell
$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\$id")
function Write-TestShortcut($file, $target) {
    $link = $shell.CreateShortcut($file)
    $link.TargetPath = $target
    $link.Save()
}
try {
    New-Item -ItemType Directory -Path $folders | Out-Null
    $exe = "$root\ScreenSh.exe"
    $key.SetValue('InstallLocation', $root)
    $key.SetValue('ShortcutName', 'ScreenSh')
    $key.SetValue('UninstallString', ('"{0}\Uninstall ScreenSh.exe" /allusers' -f $root))
    if ($sync.Invoke($null, @($key, "$root\other", '9.0.0'))) { throw 'Accepted foreign install' }
    if (!$sync.Invoke($null, @($key, $root, '9.0.0')) -or $key.GetValue('DisplayName') -cne 'Nook 9.0.0') {
        throw 'Wrong installed app name'
    }
    foreach ($folder in $folders) { Write-TestShortcut "$folder\ScreenSh.lnk" $exe }
    Write-TestShortcut "$root\Desktop\Nook.lnk" "$root\other.exe"
    $migrate.Invoke($null, @($key, $root, $folders))
    if ((Test-Path "$root\Programs\Nook.lnk") -or $key.GetValue('ShortcutName') -ne 'ScreenSh') {
        throw 'Partial rename despite a conflicting desktop link'
    }
    Write-TestShortcut "$root\Desktop\Nook.lnk" $exe
    $migrate.Invoke($null, @($key, $root, $folders))
    if ($key.GetValue('ShortcutName') -cne 'Nook') { throw 'Old uninstaller would leave links behind' }
    foreach ($folder in $folders) {
        if ((Test-Path "$folder\ScreenSh.lnk") -or $shell.CreateShortcut("$folder\Nook.lnk").TargetPath -ne $exe) {
            throw "Shortcut migration failed in $folder"
        }
    }
    Remove-Item -LiteralPath "$root\Desktop\Nook.lnk"
    $key.SetValue('ShortcutName', 'ScreenSh')
    Write-TestShortcut "$root\Programs\ScreenSh.lnk" "$root\other.exe"
    $migrate.Invoke($null, @($key, $root, $folders))
    if ((Test-Path "$root\Desktop\Nook.lnk") -or !(Test-Path "$root\Programs\ScreenSh.lnk")) {
        throw 'Restored a deleted link or removed a foreign one'
    }
    'INSTALLED_NAME_AND_SHORTCUTS_OK'
} finally {
    $key.Dispose()
    [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKey("Software\$id")
    Remove-Item -LiteralPath $root -Recurse -Force
}
