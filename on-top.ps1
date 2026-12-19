# Keeps the small Instamart window above your other windows while the tool ($Tool, its process id) uses it, without giving
# it the focus. Chrome stops drawing a window that is fully covered, and Instamart then never shows its products.
param([int]$Tool)
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class Corner {
  delegate bool Each(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int t, uint flags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [StructLayout(LayoutKind.Sequential)] struct Box { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out Box b);
  static readonly Dictionary<IntPtr, int> seen = new Dictionary<IntPtr, int>(); // how often each window was moved
  public static void Raise() {
    EnumWindows((h, l) => {
      int n; seen.TryGetValue(h, out n);
      if (!IsWindowVisible(h) || n >= 10) return true;
      var c = new StringBuilder(50); GetClassName(h, c, 50);
      if (c.ToString() != "Chrome_WidgetWin_1") return true;
      var s = new StringBuilder(300); GetWindowText(h, s, 300);
      var title = s.ToString().ToLower();
      // a popup's title has no "- Google Chrome" at the end; your normal windows do, and are left alone
      if ((title.Contains("instamart") || title.Contains("swiggy")) && !title.EndsWith("google chrome")) {
        Box b; GetWindowRect(h, out b);
        // On top, same size, no focus. Chrome only checks again whether a window is covered when one moves, so it also
        // goes a pixel up and back, for its first 2 seconds.
        SetWindowPos(h, new IntPtr(-1), b.Left, b.Top + (n % 2 == 0 ? -1 : 1), 0, 0, 0x11);
        seen[h] = n + 1;
      }
      return true;
    }, IntPtr.Zero);
  }
}
"@
$parent = Get-Process -Id $Tool
while (-not $parent.HasExited) { [Corner]::Raise(); Start-Sleep -Milliseconds 200 }
