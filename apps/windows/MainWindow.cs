using System.Text.Json;
using Microsoft.UI;
using Microsoft.UI.Input;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using VirtualKey = Windows.System.VirtualKey;

namespace ScreenDisplay;

sealed partial class MainWindow : Window
{
    public readonly Model Model = new();
    public readonly ShowCanvas Canvas;
    public readonly Grid Root = new();
    public Window? Output { get; private set; }
    public ShowCanvas? OutputCanvas { get; private set; }
    private TextBlock? _outputNotice;
    private bool _fullScreen;
    private string _outputScreen = "";

    private readonly ComboBox _pen = new() { Width = 150 };
    private readonly Border _swatch = new() { Width = 28, Height = 16, CornerRadius = new(4) };
    private readonly ColorPicker _penColor = new() { IsAlphaEnabled = false };
    private readonly Slider _size = new() { Minimum = 0.5, Maximum = 3, StepFrequency = 0.1, Width = 120 };
    private readonly Button _hide = new();
    private readonly ToggleButton _ndi = new() { Content = "NDI" };
    private readonly ToggleButton _full = new() { Content = "Full screen" };
    private readonly ToggleButton _controls = new() { Content = "Controls", IsChecked = true };
    private readonly Inspector _inspector;
    private readonly ScrollViewer _side = new() { Width = 320 };
    private readonly TextBlock _notice = new() { FontSize = 18 };
    private readonly Border _noticeBox;
    private readonly TextBlock _message = new() { Foreground = new SolidColorBrush(Colors.OrangeRed), Margin = new(8), TextWrapping = TextWrapping.Wrap };
    private string _shown = "";
    private bool _syncing, _held;

    public nint Handle => WinRT.Interop.WindowNative.GetWindowHandle(this);

    public MainWindow()
    {
        Title = "Screen Display";
        AppWindow.Resize(new(1280, 800));
        Canvas = new ShowCanvas(Model, 0);
        AutomationProperties.SetName(Canvas, "Writing surface");
        _inspector = new Inspector(this);
        try { _outputScreen = File.ReadAllText(Path.Combine(Model.Folder, "output-screen.txt")); }
        catch (IOException) { }

        _pen.ItemsSource = Model.Pens;
        _pen.SelectionChanged += (_, _) => { if (!_syncing) Do(new { c = "pen.set", pen = _pen.SelectedIndex }); };
        // Choosing a color also picks the custom pen.
        _penColor.ColorChanged += (_, e) => { if (!_syncing) Do(new { c = "pen.color", color = Inspector.Hex(e.NewColor) }); };
        _size.ValueChanged += (_, e) => { if (!_syncing) Do(new { c = "pen.size", size = e.NewValue }); };
        _hide.Click += (_, _) => Do(new { c = "ink.toggle" });
        _ndi.Click += (_, _) => { Model.Ndi = _ndi.IsChecked == true; };
        _full.Click += (_, _) => FullScreen = _full.IsChecked == true;
        _controls.Click += (_, _) => _side.Visibility = _controls.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        AutomationProperties.SetName(_pen, "Pen");
        AutomationProperties.SetName(_size, "Pen size");

        var bar = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, Padding = new(8) };
        var color = new Button { Content = _swatch, Flyout = new Flyout { Content = _penColor } };
        AutomationProperties.SetName(color, "Pen color");
        foreach (var item in new FrameworkElement[]
                 { _pen, color, _size, Command("Undo", "ink.undo"), Command("Redo", "ink.redo"), Command("Clear", "ink.clear"), _hide, _ndi, _full, _controls })
        {
            item.VerticalAlignment = VerticalAlignment.Center;
            bar.Children.Add(item);
        }

        _noticeBox = NoticeBox(_notice);
        _side.Content = _inspector.Panel;
        // A rebuild under a held pointer would end the drag.
        _side.AddHandler(UIElement.PointerPressedEvent, new PointerEventHandler((_, _) => _held = true), true);
        _side.AddHandler(UIElement.PointerReleasedEvent, new PointerEventHandler((_, _) => _held = false), true);
        _side.AddHandler(UIElement.PointerCaptureLostEvent, new PointerEventHandler((_, _) => _held = false), true);

        Root.Background = new SolidColorBrush(Windows.UI.Color.FromArgb(255, 28, 28, 28));
        Root.RowDefinitions.Add(new() { Height = GridLength.Auto });
        Root.RowDefinitions.Add(new() { Height = new(1, GridUnitType.Star) });
        Root.RowDefinitions.Add(new() { Height = GridLength.Auto });
        Root.ColumnDefinitions.Add(new() { Width = new(1, GridUnitType.Star) });
        Root.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        var scroll = new ScrollViewer { Content = bar, HorizontalScrollMode = ScrollMode.Auto, HorizontalScrollBarVisibility = ScrollBarVisibility.Auto, VerticalScrollMode = ScrollMode.Disabled };
        var stage = new Grid { Background = new SolidColorBrush(Colors.Black) };
        stage.Children.Add(Canvas);
        stage.Children.Add(_noticeBox);
        Add(scroll, 0, 0, 2);
        Add(stage, 1, 0, 1);
        Add(_side, 1, 1, 1);
        Add(_message, 2, 0, 2);
        Content = Root;

        Root.KeyDown += Shortcut;
        Root.Loaded += (_, _) => Canvas.Focus(FocusState.Programmatic);
        var timer = DispatcherQueue.CreateTimer();
        timer.Interval = TimeSpan.FromMilliseconds(100);
        timer.Tick += (_, _) => { Model.Tick(); Sync(); };
        timer.Start();
        Closed += (_, _) =>
        {
            timer.Stop();
            FullScreen = false;
            Canvas.Detach();
            Model.Quit();
        };
        Sync();
    }

    private void Add(FrameworkElement element, int row, int column, int span)
    {
        Grid.SetRow(element, row);
        Grid.SetColumn(element, column);
        Grid.SetColumnSpan(element, span);
        Root.Children.Add(element);
    }

    private Button Command(string label, string name)
    {
        var button = new Button { Content = label };
        button.Click += (_, _) => Do(new { c = name });
        return button;
    }

    private static Border NoticeBox(TextBlock words) => new()
    {
        Child = words, Background = new SolidColorBrush(Windows.UI.Color.FromArgb(230, 20, 20, 20)), CornerRadius = new(18),
        Padding = new(16, 8, 16, 8), Margin = new(0, 0, 0, 32), HorizontalAlignment = HorizontalAlignment.Center,
        VerticalAlignment = VerticalAlignment.Bottom, IsHitTestVisible = false, Visibility = Visibility.Collapsed,
    };

    public void Do(object command)
    {
        Model.Send(command);
        Sync();
    }

    /// <summary>Brings the controls up to date with the engine. The side panel is rebuilt only when
    /// something it shows changed, and not while it is being used.</summary>
    public void Sync()
    {
        _syncing = true;
        var show = Model.Show;
        _pen.SelectedIndex = show.Pen;
        _swatch.Background = new SolidColorBrush(Inspector.Parse(show.CustomColor));
        if (_penColor.Color != Inspector.Parse(show.CustomColor)) _penColor.Color = Inspector.Parse(show.CustomColor);
        if (Math.Abs(_size.Value - show.Size) > 0.05) _size.Value = show.Size;
        _hide.Content = show.Ink.Hidden ? "Show drawing" : "Hide drawing";
        _ndi.IsChecked = Model.Ndi;
        _full.IsChecked = _fullScreen;
        _syncing = false;
        _message.Text = Model.Message;
        _message.Visibility = Model.Message == "" ? Visibility.Collapsed : Visibility.Visible;
        _notice.Text = Model.Notice;
        _noticeBox.Visibility = Model.Notice == "" ? Visibility.Collapsed : Visibility.Visible;
        if (_outputNotice != null)
        {
            _outputNotice.Text = Model.Notice;
            ((Border)_outputNotice.Parent).Visibility = _noticeBox.Visibility;
        }

        var state = JsonSerializer.Serialize(new { show, Model.Midi, Model.Remote, Model.Options, Model.Cameras, screens = Screens().Select(s => s.Name), _outputScreen });
        if (state == _shown || _held) return;
        if (Root.XamlRoot != null)
        {
            if (VisualTreeHelper.GetOpenPopupsForXamlRoot(Root.XamlRoot).Count > 0) return;
            if (FocusManager.GetFocusedElement(Root.XamlRoot) is TextBox) return;
        }
        _shown = state;
        _inspector.Build();
    }

    private void Shortcut(object sender, KeyRoutedEventArgs e)
    {
        // Not while typing or in an open list or color picker.
        if (FocusManager.GetFocusedElement(((UIElement)sender).XamlRoot) is TextBox or ComboBox or ComboBoxItem) return;
        static bool Down(VirtualKey key) => InputKeyboardSource.GetKeyStateForCurrentThread(key).HasFlag(Windows.UI.Core.CoreVirtualKeyStates.Down);
        if (Down(VirtualKey.Menu)) return;
        object? command = null;
        if (Down(VirtualKey.Control))
        {
            if (e.Key == VirtualKey.Z) command = new { c = Down(VirtualKey.Shift) ? "ink.redo" : "ink.undo" };
            else if (e.Key == VirtualKey.Y) command = new { c = "ink.redo" };
            else return;
        }
        else if (e.Key == VirtualKey.F) FullScreen = !_fullScreen;
        else if (e.Key == VirtualKey.Escape && _fullScreen) FullScreen = false;
        else if (e.Key == VirtualKey.S)
        {
            _controls.IsChecked = _controls.IsChecked != true;
            _side.Visibility = _controls.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        }
        else if (e.Key is >= VirtualKey.Number1 and <= VirtualKey.Number9) command = new { c = "pen.set", pen = e.Key - VirtualKey.Number1 };
        else if (e.Key is >= VirtualKey.NumberPad1 and <= VirtualKey.NumberPad9) command = new { c = "pen.set", pen = e.Key - VirtualKey.NumberPad1 };
        else
        {
            var name = e.Key switch
            {
                VirtualKey.C => "ink.clear", VirtualKey.H => "ink.toggle", VirtualKey.Z => "ink.undo",
                VirtualKey.E => "pen.eraser", VirtualKey.P => "pen.next", _ => null,
            };
            if (name == null) return;
            command = new { c = name };
        }
        if (command != null) Do(command);
        e.Handled = true;
    }

    // The displays, named by their place and size: Windows gives no short name of its own here.
    public static List<(string Name, DisplayArea Area)> Screens()
    {
        var all = DisplayArea.FindAll();
        var list = new List<(string, DisplayArea)>();
        // By index: walking this list with foreach throws.
        for (var i = 0; i < all.Count; i++) list.Add(($"Display {i + 1} ({all[i].OuterBounds.Width} × {all[i].OuterBounds.Height})", all[i]));
        return list;
    }

    /// <summary>Kept by name, so a display that is unplugged is used again when it comes back.</summary>
    public string OutputScreen
    {
        get => _outputScreen;
        set
        {
            _outputScreen = value;
            try
            {
                Directory.CreateDirectory(Model.Folder);
                File.WriteAllText(Path.Combine(Model.Folder, "output-screen.txt"), value);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Model.Problem = e.Message; }
            if (!_fullScreen) return;
            FullScreen = false;
            FullScreen = true;
        }
    }

    public bool FullScreen
    {
        get => _fullScreen;
        set
        {
            if (value == _fullScreen) return;
            _fullScreen = value;
            if (value) OpenOutput();
            else CloseOutput();
        }
    }

    private void OpenOutput()
    {
        var screens = Screens();
        // With nothing chosen, the last display is the likely projector.
        var screen = _outputScreen == "" ? screens.LastOrDefault().Area : screens.FirstOrDefault(s => s.Name == _outputScreen).Area;
        if (screen == null)
        {
            _fullScreen = false;
            Model.Problem = "That display isn't connected.";
            return;
        }
        // 1.x is drawn on where it is shown, so this takes the pointer as the main window does.
        OutputCanvas = new ShowCanvas(Model, 1);
        _outputNotice = new TextBlock { FontSize = 24, Foreground = new SolidColorBrush(Colors.White) };
        var content = new Grid { Background = new SolidColorBrush(Colors.Black), RequestedTheme = ElementTheme.Dark };
        content.Children.Add(OutputCanvas);
        // Over the picture on this screen only; the engine's outputs never carry it.
        content.Children.Add(NoticeBox(_outputNotice));
        content.KeyDown += Shortcut;
        content.Loaded += (_, _) => OutputCanvas?.Focus(FocusState.Programmatic);
        Output = new Window { Title = "Screen Display output", Content = content };
        Output.AppWindow.Move(new(screen.OuterBounds.X, screen.OuterBounds.Y));
        Output.AppWindow.SetPresenter(AppWindowPresenterKind.FullScreen);
        Output.Closed += (_, _) =>
        {
            // Closed by the system (Alt+F4).
            if (!_fullScreen) return;
            _fullScreen = false;
            OutputCanvas?.Detach();
            (Output, OutputCanvas, _outputNotice) = (null, null, null);
        };
        Output.Activate();
    }

    private void CloseOutput()
    {
        var window = Output;
        OutputCanvas?.Detach();
        (Output, OutputCanvas, _outputNotice) = (null, null, null);
        window?.Close();
    }
}
