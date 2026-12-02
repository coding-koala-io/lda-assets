param([string]$SetupTarget = '')
$ErrorActionPreference = 'Stop'
# Win32 credential blobs belong to the calling developer, including rotated refresh tokens.
# Add-Type builds in memory. No command arguments, errors or files contain credential values.
try {
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [Console]::InputEncoding = $utf8
  [Console]::OutputEncoding = $utf8
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LdaPullVault {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  public struct Credential {
    public uint Flags, Type; public string TargetName, Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize; public IntPtr CredentialBlob;
    public uint Persist, AttributeCount; public IntPtr Attributes;
    public string TargetAlias, UserName;
  }
  [DllImport("advapi32", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool Read(string target, uint type, uint flags, out IntPtr ptr);
  [DllImport("advapi32", EntryPoint="CredWriteW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool Write(ref Credential credential, uint flags);
  [DllImport("advapi32", EntryPoint="CredDeleteW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool Remove(string target, uint type, uint flags);
  [DllImport("advapi32", EntryPoint="CredFree")] public static extern void Free(IntPtr ptr);
}
'@
  if ($SetupTarget) { $request = @{action='setup';target=$SetupTarget} }
  else { $request = [Console]::In.ReadToEnd() | ConvertFrom-Json }
  if ($request.target -notmatch '^LDA/Assets/[a-z0-9][a-z0-9-]{0,62}$') { throw 'Invalid target' }
  if ($request.action -eq 'read') {
    $ptr = [IntPtr]::Zero
    if (-not [LdaPullVault]::Read($request.target,1,0,[ref]$ptr)) { throw 'Unavailable' }
    try {
      $credential = [Runtime.InteropServices.Marshal]::PtrToStructure($ptr,[type][LdaPullVault+Credential])
      $storedBytes = New-Object byte[] $credential.CredentialBlobSize
      [Runtime.InteropServices.Marshal]::Copy($credential.CredentialBlob,$storedBytes,0,$storedBytes.Length)
      $text = [Text.Encoding]::UTF8.GetString($storedBytes)
      [Console]::Out.Write($text)
    } finally { [LdaPullVault]::Free($ptr) }
  } elseif ($request.action -in @('write','setup')) {
    $value = $request.value
    if ($request.action -eq 'setup') {
      # Prompts go to the console; masked input never crosses argv or shell history.
      $value = @{}
      foreach ($key in @('client_id','client_secret','refresh_token')) {
        $secure = Read-Host "$key (masked)" -AsSecureString
        $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { $value[$key] = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
      }
    }
    $json = $value | ConvertTo-Json -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($json)
    if ($bytes.Length -gt 2560) { throw 'Credential too large' }
    $blob = [Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
    try {
      [Runtime.InteropServices.Marshal]::Copy($bytes,0,$blob,$bytes.Length)
      $credential = New-Object LdaPullVault+Credential
      $credential.Type=1; $credential.TargetName=$request.target; $credential.UserName='LDA developer pull'
      $credential.Persist=2; $credential.CredentialBlobSize=$bytes.Length; $credential.CredentialBlob=$blob
      if (-not [LdaPullVault]::Write([ref]$credential,0)) { throw 'Write failed' }
    } finally {
      for ($i=0; $i -lt $bytes.Length; $i++) { [Runtime.InteropServices.Marshal]::WriteByte($blob,$i,0) }
      [Runtime.InteropServices.Marshal]::FreeHGlobal($blob)
    }
    [Console]::Out.Write('{"ok":true}')
  } elseif ($request.action -eq 'remove') {
    [void][LdaPullVault]::Remove($request.target,1,0); [Console]::Out.Write('{"ok":true}')
  } else { throw 'Unsupported operation' }
} catch { [Console]::Error.Write('Windows credential operation failed'); exit 1 }
