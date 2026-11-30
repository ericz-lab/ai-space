# Real input and window checks on Windows for dev/desktop-selftest.ts, through SendInput and the
# window's own styles. Run by the harness one action at a time:
#
#   windows.ps1 key-hold <ms> [altgr]       Right Alt held for <ms> (with altgr: Left Ctrl first, as an
#                                           AltGr keyboard layout sends it), then released
#   windows.ps1 pointer <x> <y> [click]     the pointer moved to x,y (physical pixels) by SendInput, then a left click
#   windows.ps1 inspect <hwnd>              the window's extended styles, the window in front, its DPI
#
# Only for the test's own windows on a runner's desktop: it never runs on a person's computer.
param([string]$action, [string]$a1, [string]$a2, [string]$a3)
$ErrorActionPreference = 'Stop'
Add-Type -Namespace AiSpaceTest -Name In -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
[StructLayout(LayoutKind.Sequential)] public struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
[StructLayout(LayoutKind.Explicit)] public struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
[StructLayout(LayoutKind.Sequential)] public struct INPUT { public uint type; public UNION u; }
[DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint n, INPUT[] inputs, int size);
[DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
[DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
[DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int index);
[DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
[StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }
[DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
[DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint cmd);
public static uint Key(ushort vk, ushort scan, uint flags) {
  var i = new INPUT[1];
  i[0].type = 1; i[0].u.ki.wVk = vk; i[0].u.ki.wScan = scan; i[0].u.ki.dwFlags = flags;
  return SendInput(1, i, Marshal.SizeOf(typeof(INPUT)));
}
[DllImport("user32.dll")] public static extern int GetSystemMetrics(int index);
// The pointer moved by an input event (absolute, over the whole virtual desktop): what a mouse sends, so the
// low-level hook Electron forwards an ignoring window's moves through sees it (SetCursorPos makes no event).
public static uint MoveTo(int x, int y) {
  int vx = GetSystemMetrics(76), vy = GetSystemMetrics(77), vw = GetSystemMetrics(78), vh = GetSystemMetrics(79);
  var i = new INPUT[1];
  i[0].type = 0;
  i[0].u.mi.dx = (int)Math.Round((x - vx) * 65535.0 / Math.Max(1, vw - 1));
  i[0].u.mi.dy = (int)Math.Round((y - vy) * 65535.0 / Math.Max(1, vh - 1));
  i[0].u.mi.dwFlags = 0x0001 | 0x4000 | 0x8000;
  var sent = SendInput(1, i, Marshal.SizeOf(typeof(INPUT)));
  // The normalised position can round a pixel off: exactly there after the event.
  SetCursorPos(x, y);
  return sent;
}
public static uint Mouse(uint flags) {
  var i = new INPUT[1];
  i[0].type = 0; i[0].u.mi.dwFlags = flags;
  return SendInput(1, i, Marshal.SizeOf(typeof(INPUT)));
}
'@
$T = [AiSpaceTest.In]
switch ($action) {
  'key-hold' {
    $ms = [int]$a1
    $altgr = $a2 -eq 'altgr'
    # VK_LCONTROL 0xA2 scan 0x1D; VK_RMENU 0xA5 scan 0x38 extended (KEYEVENTF_EXTENDEDKEY 1, KEYUP 2)
    if ($altgr) { $null = $T::Key(0xA2, 0x1D, 0) }
    $sent = $T::Key(0xA5, 0x38, 1)
    Start-Sleep -Milliseconds $ms
    $null = $T::Key(0xA5, 0x38, 3)
    if ($altgr) { $null = $T::Key(0xA2, 0x1D, 2) }
    "sent $sent"
  }
  'pointer' {
    $null = $T::MoveTo([int]$a1, [int]$a2)
    if ($a3 -eq 'click') {
      Start-Sleep -Milliseconds 300
      # A small move first, so a window that lets clicks through by forwarded moves has seen the pointer there.
      $null = $T::MoveTo([int]$a1 + 1, [int]$a2)
      $null = $T::MoveTo([int]$a1, [int]$a2)
      Start-Sleep -Milliseconds 300
      $null = $T::Mouse(0x2)
      Start-Sleep -Milliseconds 80
      $null = $T::Mouse(0x4)
    }
    "moved"
  }
  'inspect' {
    $h = [IntPtr][long]$a1
    $ex = $T::GetWindowLongPtr($h, -20).ToInt64()
    $r = New-Object AiSpaceTest.In+RECT
    $null = $T::GetWindowRect($h, [ref]$r)
    $fg = $T::GetForegroundWindow()
    $topmost = ($ex -band 0x8) -ne 0
    $tool = ($ex -band 0x80) -ne 0
    $noactivate = ($ex -band 0x08000000) -ne 0
    $appwindow = ($ex -band 0x40000) -ne 0
    $visible = $T::IsWindowVisible($h)
    "exstyle 0x{0:x} topmost {1} toolwindow {2} noactivate {3} appwindow {4} visible {5} foreground {6} rect {7},{8},{9},{10} dpi {11}" -f $ex, $topmost, $tool, $noactivate, $appwindow, $visible, ($fg -eq $h), $r.Left, $r.Top, $r.Right, $r.Bottom, $T::GetDpiForWindow($h)
  }
  default { throw "unknown action $action" }
}
