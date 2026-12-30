using System.Runtime.InteropServices;
using System.Text;

namespace ScreenDisplay;

/// <summary>An unattended check: SD_PROOF=1 draws, reads the screen back, opens and closes the
/// full-screen output and the web remote, writes what it saw to SD_PROOF_FILE and exits, with 1
/// when something was wrong.</summary>
static partial class Proof
{
    private static readonly StringBuilder Report = new();
    private static readonly List<string> Failures = [];
    private static string? File_ => Environment.GetEnvironmentVariable("SD_PROOF_FILE");

    [StructLayout(LayoutKind.Sequential)] private struct Spot { public int X, Y; }
    [LibraryImport("user32.dll")] private static partial nint GetDC(nint window);
    [LibraryImport("user32.dll")] private static partial int ReleaseDC(nint window, nint dc);
    [LibraryImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static partial bool ClientToScreen(nint window, ref Spot point);
    [LibraryImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static partial bool SetForegroundWindow(nint window);
    [LibraryImport("gdi32.dll")] private static partial uint GetPixel(nint dc, int x, int y);

    private static void Write()
    {
        if (File_ is { } file) File.WriteAllText(file, Report + (Failures.Count == 0 ? "PASS\n" : "FAIL: " + string.Join("; ", Failures) + "\n"));
    }

    public static void Crashed(Exception e)
    {
        if (File_ == null) return;
        Failures.Add("crashed: " + e);
        Write();
        Environment.Exit(1);
    }

    /// <summary>What is on screen at a point of the show's frame, as red, green, blue.</summary>
    private static (int R, int G, int B) Seen(MainWindow window, ShowCanvas canvas, nint handle, double x, double y)
    {
        var root = canvas.XamlRoot;
        var at = canvas.Place(x, y, root.Content);
        var spot = new Spot { X = (int)(at.X * root.RasterizationScale), Y = (int)(at.Y * root.RasterizationScale) };
        ClientToScreen(handle, ref spot);
        var dc = GetDC(0);
        var color = GetPixel(dc, spot.X, spot.Y);
        ReleaseDC(0, dc);
        return ((int)(color & 255), (int)(color >> 8 & 255), (int)(color >> 16 & 255));
    }

    private static void Check(bool ok, string what)
    {
        Report.AppendLine((ok ? "ok   " : "FAIL ") + what);
        if (!ok) Failures.Add(what);
        Write();
    }

    private static bool Green((int R, int G, int B) c) => Math.Abs(c.R - 0x20) < 12 && Math.Abs(c.G - 0xc0) < 12 && Math.Abs(c.B - 0x40) < 12;

    public static async void StartIfAsked(MainWindow window)
    {
        if (Environment.GetEnvironmentVariable("SD_PROOF") == null) return;
        var model = window.Model;
        try
        {
            await Task.Delay(3000);
            SetForegroundWindow(window.Handle);
            Check(model.Engine != null, $"engine started [{model.Problem}]");
            if (model.Engine == null) throw new InvalidOperationException("no engine");
            window.Do(new { c = "background.set", mode = "blank", color = "#20c040" });
            await Task.Delay(1500);
            var seen = Seen(window, window.Canvas, window.Handle, 960, 200);
            Check(Green(seen), $"background on screen {seen}");

            window.Do(new { c = "pen.set", pen = 0 });
            window.Do(new { c = "ink.begin", x = 300, y = 540, p = 1 });
            window.Do(new { c = "ink.points", points = new[] { new { x = 1600, y = 540, p = 1 } } });
            window.Do(new { c = "ink.end" });
            await Task.Delay(1000);
            seen = Seen(window, window.Canvas, window.Handle, 960, 540);
            Check(seen.R > 150 && seen.G < 100, $"red stroke on screen {seen}");

            // What the side panel sends, to check the engine takes it and the show reads back.
            window.Do(new { c = "layer.update", id = "ink", opacity = 0.9 });
            window.Do(new { c = "area.set", width = "half", side = "right" });
            Check(model.Show.AreaWidth == "half" && model.Problem == "", $"area and layer commands [{model.Problem}]");
            window.Do(new { c = "area.set", width = "full" });
            window.Do(new { c = "layer.update", id = "ink", opacity = 1 });
            Report.AppendLine($"cameras {model.Cameras.Length}, midi inputs {model.Midi?.Inputs.Length}, screens {MainWindow.Screens().Count}");

            window.AppWindow.Resize(new(1100, 700));
            await Task.Delay(1500);
            seen = Seen(window, window.Canvas, window.Handle, 960, 200);
            Check(Green(seen), $"background after resizing {seen}");

            window.FullScreen = true;
            await Task.Delay(3000);
            if (window is { Output: { } output, OutputCanvas: { } canvas })
            {
                var handle = WinRT.Interop.WindowNative.GetWindowHandle(output);
                SetForegroundWindow(handle);
                await Task.Delay(1000);
                seen = Seen(window, canvas, handle, 960, 200);
                Check(Green(seen), $"background on the full-screen output {seen}");
                var s = model.Engine.Stats();
                Check(s.Windows == 2, $"two windows attached ({s.Windows})");
            }
            else Check(false, $"full-screen output opened [{model.Problem}]");
            window.FullScreen = false;
            await Task.Delay(1000);

            var before = model.Engine.Stats();
            await Task.Delay(2000);
            var after = model.Engine.Stats();
            Check(after.Windows == 1 && after.Frames - before.Frames > 20,
                  $"one window, {after.Frames - before.Frames} frames in 2 s, late {after.Late}, missed presents {after.MissedPresents}");
            Check(after.Error == "", $"engine error [{after.Error}]");

            // Last: Windows may put its firewall question over the screen.
            model.SetRemote(true);
            window.Sync();
            await Task.Delay(1000);
            using var http = new HttpClient();
            var page = await http.GetAsync($"http://127.0.0.1:{model.Options!.Port}/");
            Check(page.IsSuccessStatusCode, $"web remote page {(int)page.StatusCode}, {model.Remote?.Urls.Length} addresses [{model.Remote?.Error}]");
            model.SetRemote(false);
        }
        catch (Exception e) { Check(false, "stopped by " + e); }
        Write();
        window.Close();
        Environment.Exit(Failures.Count == 0 ? 0 : 1);
    }
}
