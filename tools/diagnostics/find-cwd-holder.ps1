# find-cwd-holder.ps1 - read-only: which running processes have a given directory as their current
# working directory.
# Repository tool since 30.11.2026 (Qwen2API-mhz): taken from a volatile directory of the development
# machine as it stood that day (find-cwd-holder.ps1, sha256
# 56a033c9eef45b02c51b14316b0fb5211bdaf1a78a5ae436c5f46d96652edc5a); that copy had the directory
# written into it and matched as a fragment of the path. Changed here besides the comment lines: the
# directory is a parameter, matched as a whole path (without case, a trailing separator and the
# short (8.3) form of a name); a directory that does not exist - or a path of another provider, as a
# registry key - is said so, and the script ends with 1; the line of the script's own process says
# so, and the current directory is read without the closing NUL some releases of Windows count in
# its length.
# Usage: powershell -NoProfile -File tools/diagnostics/find-cwd-holder.ps1 [<directory> [-Subtree]]
# Since Qwen2API-a85 (2026-12-01): the switch -Subtree — the holders of the directory given, and of
# every directory inside it (subdirectories of any depth); without it, as before, the exact
# directory only. The comparison is by the same canon in both: long names, no trailing separator,
# without case; the directory itself counts as inside.
# Run it with a 64-bit PowerShell (System32, not SysWOW64). Reads the current directory of each
# process from its process parameters; processes that cannot be opened are counted as unreadable.
# Nothing is ended and nothing is changed: the temporary directory has the same entries after a
# run as before (Add-Type compiles one small piece of C# at the start; checked 2026-11-30, UTC).
# The offsets are those of a 64-bit process. A 32-bit process is read through them all the same,
# and what they give for it is not its current directory: checked on 2026-11-30 (UTC) with one
# 32-bit cmd.exe, which was found neither under the directory it was started in nor under the one it
# changed into; other kinds of 32-bit processes were not checked. Take a 32-bit holder as not seen.
# A directory is compared as the path it is spelled by: a mapped drive and the share behind it are
# two names here, and so are a link and what it points at.
# The script is ASCII on purpose: PowerShell 5.1 reads a file without a BOM as ANSI.
param([string]$Directory = (Get-Location).Path, [switch]$Subtree)

$src = @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class CwdReader {
  [StructLayout(LayoutKind.Sequential)]
  public struct PBI { public IntPtr Reserved1; public IntPtr PebBaseAddress; public IntPtr Reserved2_0; public IntPtr Reserved2_1; public IntPtr UniqueProcessId; public IntPtr Reserved3; }
  [DllImport("ntdll.dll")] public static extern int NtQueryInformationProcess(IntPtr h, int cls, ref PBI pbi, int len, out int ret);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(int access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool ReadProcessMemory(IntPtr h, IntPtr addr, byte[] buf, int size, out IntPtr read);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern uint GetLongPathNameW(string path, StringBuilder longPath, uint size);
  static long Ptr(IntPtr h, long addr) {
    byte[] buf = new byte[8]; IntPtr r;
    if (!ReadProcessMemory(h, new IntPtr(addr), buf, 8, out r)) return 0;
    return BitConverter.ToInt64(buf, 0);
  }
  // returns the current directory, "" when it cannot be read, null when the process cannot be opened
  public static string Get(int pid) {
    IntPtr h = OpenProcess(0x0410, false, pid); // QUERY_INFORMATION | VM_READ
    if (h == IntPtr.Zero) return null;
    try {
      PBI pbi = new PBI(); int ret;
      if (NtQueryInformationProcess(h, 0, ref pbi, Marshal.SizeOf(pbi), out ret) != 0) return "";
      long pp = Ptr(h, pbi.PebBaseAddress.ToInt64() + 0x20); // PEB.ProcessParameters
      if (pp == 0) return "";
      byte[] cur = new byte[24]; IntPtr r;
      if (!ReadProcessMemory(h, new IntPtr(pp + 0x38), cur, 24, out r)) return ""; // RTL_USER_PROCESS_PARAMETERS.CurrentDirectory
      int len = BitConverter.ToUInt16(cur, 0);
      long sb = BitConverter.ToInt64(cur, 8);
      if (len < 4 || len > 4096 || sb == 0) return "";
      byte[] s = new byte[len];
      if (!ReadProcessMemory(h, new IntPtr(sb), s, len, out r)) return "";
      return Encoding.Unicode.GetString(s).TrimEnd('\0');
    } finally { CloseHandle(h); }
  }
  // a directory as one path is compared with another: the long names of it, no separator at the end
  public static string Canon(string path) {
    if (path == null) return "";
    string n = path.TrimEnd(new char[] { '\\', '/' });
    if (n.Length == 2 && n[1] == ':') n = n + "\\";
    StringBuilder sb = new StringBuilder(4096);
    uint size = GetLongPathNameW(n, sb, (uint)sb.Capacity);
    return size > 0 && size < sb.Capacity ? sb.ToString() : n;
  }
}
'@
if (-not ('CwdReader' -as [type])) { Add-Type -TypeDefinition $src }

$wanted = [CwdReader]::Canon($Directory)
# Since Qwen2API-mhz (2026-11-30): a path of another provider is refused as well - Test-Path would
# take a registry key for a container.
$item = Get-Item -LiteralPath $Directory -ErrorAction SilentlyContinue
if ($null -eq $item -or -not $item.PSIsContainer -or $item.PSProvider.Name -ne 'FileSystem') {
  "no such directory: $Directory"
  exit 1
}
"wanted: $Directory"
$total = 0; $unreadable = 0; $hits = 0
$prefix = $wanted + '\'
if ($wanted.EndsWith('\')) { $prefix = $wanted }
foreach ($p in Get-CimInstance Win32_Process) {
  $total++
  $cwd = [CwdReader]::Get([int]$p.ProcessId)
  if ($null -eq $cwd) { $unreadable++; continue }
  $where = [CwdReader]::Canon($cwd)
  $hit = if ($Subtree) {
    [string]::Equals($where, $wanted, [StringComparison]::OrdinalIgnoreCase) -or $where.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
  } else {
    [string]::Equals($where, $wanted, [StringComparison]::OrdinalIgnoreCase)
  }
  if ($hit) {
    $hits++
    $self = if ($p.ProcessId -eq $PID) { ' (this script)' } else { '' }
    "HOLDER {0} {1} created {2} parent {3} | {4}{5}" -f $p.ProcessId, $p.Name, $p.CreationDate.ToString('yyyy-MM-dd HH:mm:ss'), $p.ParentProcessId, $cwd, $self
  }
}
"processes {0}, unreadable {1}, holders found {2}" -f $total, $unreadable, $hits
exit 0
