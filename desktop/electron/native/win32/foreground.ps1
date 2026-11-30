# The window in front and whether its process runs elevated (as administrator), for the desktop
# client's key hook (src/main/win/foreground.ts): Windows keeps a low-level keyboard hook of a
# normal process from seeing the keys while an elevated window has the keyboard (UIPI), so the
# client tells the person instead of staying silent. One line per change on standard output:
#
#   self <0|1>                     once: whether this client itself runs elevated
#   fg <pid> <0|1|?> <exe name>    the foreground window's process, elevated (1), not (0), unknown (?)
#
# It reads only: GetForegroundWindow, GetWindowThreadProcessId, OpenProcess with
# PROCESS_QUERY_LIMITED_INFORMATION, OpenProcessToken with TOKEN_QUERY and TokenElevation. A token
# it may not open (access denied) belongs to a process above this one: reported as elevated. It ends
# when its standard input closes (the client quit) and after 24 hours at most.
$ErrorActionPreference = 'Stop'
Add-Type -Namespace AiSpace -Name Fg -MemberDefinition @'
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
[DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
[DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
[DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();
[DllImport("advapi32.dll", SetLastError = true)] public static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
[DllImport("advapi32.dll", SetLastError = true)] public static extern bool GetTokenInformation(IntPtr token, int cls, out int info, int len, out int retLen);
[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool QueryFullProcessImageName(IntPtr process, int flags, System.Text.StringBuilder name, ref int size);

// 1 elevated, 0 not, -1 unknown (the process could not be opened), 2 the token was refused (a higher process)
public static int Elevated(IntPtr process) {
  IntPtr token;
  if (!OpenProcessToken(process, 0x0008, out token)) return Marshal.GetLastWin32Error() == 5 ? 2 : -1;
  int elevated, len;
  bool ok = GetTokenInformation(token, 20, out elevated, 4, out len);
  CloseHandle(token);
  return ok ? (elevated != 0 ? 1 : 0) : -1;
}
public static string Describe(IntPtr hwnd) {
  uint pid;
  GetWindowThreadProcessId(hwnd, out pid);
  if (pid == 0) return "0 ? -";
  IntPtr p = OpenProcess(0x1000, false, pid);
  if (p == IntPtr.Zero) return pid + " " + (Marshal.GetLastWin32Error() == 5 ? "1" : "?") + " -";
  int e = Elevated(p);
  var sb = new System.Text.StringBuilder(1024);
  int size = sb.Capacity;
  string name = QueryFullProcessImageName(p, 0, sb, ref size) ? System.IO.Path.GetFileName(sb.ToString()) : "-";
  CloseHandle(p);
  return pid + " " + (e == 1 || e == 2 ? "1" : e == 0 ? "0" : "?") + " " + name.Replace(' ', '_');
}
'@
[Console]::Out.WriteLine('self ' + ([int]([AiSpace.Fg]::Elevated([AiSpace.Fg]::GetCurrentProcess()) -eq 1)))
[Console]::Out.Flush()
$stdin = [Console]::In
$readLine = $stdin.ReadLineAsync()
$last = ''
$until = (Get-Date).AddHours(24)
while ((Get-Date) -lt $until) {
  if ($readLine.IsCompleted) { break }
  $line = 'fg ' + [AiSpace.Fg]::Describe([AiSpace.Fg]::GetForegroundWindow())
  if ($line -ne $last) {
    [Console]::Out.WriteLine($line)
    [Console]::Out.Flush()
    $last = $line
  }
  Start-Sleep -Milliseconds 400
}
