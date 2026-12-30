using System.Runtime.InteropServices;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using WinRT;

namespace ScreenDisplay;

/// <summary>A window into the engine's picture that is also the writing surface. The panel is
/// always 1920 by 1080 and a Viewbox scales it, so it is letterboxed, needs no resizing, and the
/// pointer arrives in the show's own frame.</summary>
sealed partial class ShowCanvas : UserControl
{
    // WinUI 3's ISwapChainPanelNative (UWP's has another id).
    private static Guid _panelNative = new("63aad0b8-7c24-40ff-85a8-640d944cc325");
    private readonly Model _model;
    private readonly uint _id;
    private readonly SwapChainPanel _panel = new() { Width = 1920, Height = 1080, ManipulationMode = ManipulationModes.None };
    private readonly TripleTap _taps = new();
    private bool _attached, _drawing;

    public ShowCanvas(Model model, uint id)
    {
        (_model, _id) = (model, id);
        IsTabStop = true;
        Content = new Viewbox { Child = _panel, Stretch = Stretch.Uniform };
        _panel.Loaded += (_, _) => Attach();
        _panel.PointerPressed += Pressed;
        _panel.PointerMoved += Moved;
        _panel.PointerReleased += Released;
        _panel.PointerCaptureLost += (_, _) => End();
    }

    private void Attach()
    {
        if (_attached || _model.Engine == null) return;
        var unknown = ((IWinRTObject)_panel).NativeObject.ThisPtr;
        Marshal.ThrowExceptionForHR(Marshal.QueryInterface(unknown, ref _panelNative, out var native));
        // The engine takes its own reference, here on the UI thread.
        _model.Engine.Attach(_id, (ulong)native, 1920, 1080);
        Marshal.Release(native);
        _attached = true;
    }

    public void Detach()
    {
        if (!_attached) return;
        _model.Engine?.Detach(_id);
        _attached = false;
    }

    /// <summary>Where a point of the show's frame is, in the coordinates of <paramref name="root"/>.</summary>
    public Windows.Foundation.Point Place(double x, double y, UIElement root) => _panel.TransformToVisual(root).TransformPoint(new(x, y));

    private object Sample(PointerPoint at) =>
        // A mouse reports half pressure in WinUI and 1.x's full; a pen reports how hard.
        new { x = at.Position.X, y = at.Position.Y, p = at.PointerDeviceType == PointerDeviceType.Mouse ? 1.0 : at.Properties.Pressure };

    private void Pressed(object sender, PointerRoutedEventArgs e)
    {
        Focus(FocusState.Programmatic);
        var at = e.GetCurrentPoint(_panel);
        if (at.PointerDeviceType == PointerDeviceType.Mouse && !at.Properties.IsLeftButtonPressed) return;
        e.Handled = true;
        if (_taps.Down(e.GetCurrentPoint(null).Position, at.Timestamp / 1e6))
        {
            _model.Send(new { c = "ink.clear" });
            return;
        }
        _panel.CapturePointer(e.Pointer);
        _drawing = true;
        var p = at.PointerDeviceType == PointerDeviceType.Mouse ? 1.0 : at.Properties.Pressure;
        _model.Send(new { c = "ink.begin", x = at.Position.X, y = at.Position.Y, p }, drawing: true);
    }

    private void Moved(object sender, PointerRoutedEventArgs e)
    {
        if (!_drawing) return;
        _taps.Moved(e.GetCurrentPoint(null).Position);
        // Every point since the last event, which arrive newest first.
        var points = e.GetIntermediatePoints(_panel).Reverse().Select(Sample).ToArray();
        _model.Send(new { c = "ink.points", points }, drawing: true);
    }

    private void Released(object sender, PointerRoutedEventArgs e)
    {
        if (!_drawing) return;
        _taps.Up(e.GetCurrentPoint(null).Position, e.GetCurrentPoint(null).Timestamp / 1e6);
        End();
        _panel.ReleasePointerCapture(e.Pointer);
    }

    private void End()
    {
        if (!_drawing) return;
        _drawing = false;
        _model.Send(new { c = "ink.end" }, drawing: true);
    }
}

/// <summary>1.x's gesture: a third quick tap in the same place clears the drawing.</summary>
sealed class TripleTap
{
    private Windows.Foundation.Point _downAt, _last, _tapAt;
    private double _downTime, _travel, _tapTime;
    private int _count;

    private static double Far(Windows.Foundation.Point a, Windows.Foundation.Point b) => double.Hypot(a.X - b.X, a.Y - b.Y);
    private bool IsNear(Windows.Foundation.Point point, double time) => time - _tapTime < 0.35 && Far(point, _tapAt) < 40;

    /// <summary>True when this press is the third tap, which clears instead of drawing.</summary>
    public bool Down(Windows.Foundation.Point point, double time)
    {
        if (_count >= 2 && IsNear(point, time))
        {
            _count = 0;
            _travel = double.PositiveInfinity;
            return true;
        }
        (_downAt, _last, _downTime, _travel) = (point, point, time, 0);
        return false;
    }

    public void Moved(Windows.Foundation.Point point)
    {
        _travel += Far(point, _last);
        _last = point;
    }

    public void Up(Windows.Foundation.Point point, double time)
    {
        if (!(_travel < 10 && time - _downTime < 0.25))
        {
            _count = 0;
            return;
        }
        _count = IsNear(point, time) ? _count + 1 : 1;
        (_tapAt, _tapTime) = (point, time);
    }
}
