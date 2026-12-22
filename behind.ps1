# Brings the tool's Chrome back from minimised, behind your other windows and without taking the focus: a minimised window
# draws nothing, so the apps would show no products. $Port: its debugging port, which tells it apart from your own Chrome.
param([int]$Port)
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class Behind {
  delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowThreadProcessId(IntPtr h, out int p);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int how);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint flags);
  public static void Restore(int pid) {
    EnumWindows((h, l) => {
      int p; GetWindowThreadProcessId(h, out p);
      // shown at its size without the focus, then put behind every other window
      if (p == pid && IsWindowVisible(h) && IsIconic(h)) { ShowWindow(h, 4); SetWindowPos(h, new IntPtr(1), 0, 0, 0, 0, 0x13); }
      return true;
    }, IntPtr.Zero);
  }
}
"@
Get-CimInstance Win32_Process -Filter "name='chrome.exe'" |
    Where-Object { $_.CommandLine -match "--remote-debugging-port=$Port\b" -and $_.CommandLine -notmatch '--type=' } |
    ForEach-Object { [Behind]::Restore($_.ProcessId) }
