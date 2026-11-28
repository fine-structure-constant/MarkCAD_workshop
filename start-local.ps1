$ErrorActionPreference = 'Stop'

function Read-MarkCADPassword([string]$Prompt) {
    $secret = Read-Host -Prompt $Prompt -AsSecureString
    $address = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try {
        [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($address)
    } finally {
        [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($address)
        $secret.Dispose()
    }
}

$oldViewer = $env:MARKCAD_VIEW_PASSWORD
$oldEditor = $env:MARKCAD_UPLOAD_PASSWORD
try {
    $env:MARKCAD_VIEW_PASSWORD = Read-MarkCADPassword '查阅口令（至少 12 字符）'
    $env:MARKCAD_UPLOAD_PASSWORD = Read-MarkCADPassword '独立上传口令（至少 12 字符）'
    if ($env:MARKCAD_UPLOAD_PASSWORD.Length -lt 12) {
        throw '本机上传需要至少 12 字符的上传口令。'
    }
    node (Join-Path $PSScriptRoot 'server.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'MarkCAD 检验台启动失败。' }
} finally {
    $env:MARKCAD_VIEW_PASSWORD = $oldViewer
    $env:MARKCAD_UPLOAD_PASSWORD = $oldEditor
}
