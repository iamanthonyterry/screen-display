using System.Globalization;
using System.Runtime.InteropServices.WindowsRuntime;
using Microsoft.UI;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using QRCoder;
using Windows.Storage.Pickers;
using Color = Windows.UI.Color;
using VirtualKey = Windows.System.VirtualKey;
using uniffi.sd_ffi;

namespace ScreenDisplay;

/// <summary>The side panel. It is built again from the model whenever something it shows changes,
/// so every control is given its value before its handler.</summary>
sealed class Inspector(MainWindow window)
{
    public readonly StackPanel Panel = new() { Spacing = 8, Padding = new(12) };
    private readonly Model _model = window.Model;
    private bool _showNotes, _showPage;

    private static readonly (string Id, string Label)[] WebTools =
    [
        ("custom", "Custom color"), ("size", "Size"), ("undo", "Undo"), ("clear", "Clear"), ("hide", "Hide / show drawing"),
        ("penOnly", "Pencil only"), ("fullscreen", "Fullscreen"), ("hideBar", "Hide toolbar"),
    ];

    public static Color Parse(string hex)
    {
        var v = uint.TryParse(hex.TrimStart('#'), NumberStyles.HexNumber, null, out var n) ? n : 0;
        return Color.FromArgb(255, (byte)(v >> 16), (byte)(v >> 8), (byte)v);
    }

    public static string Hex(Color c) => $"#{c.R:x2}{c.G:x2}{c.B:x2}";

    public void Build()
    {
        Panel.Children.Clear();
        Background();
        Heading("Drawing area");
        Choice("Width", [("full", "Full"), ("half", "Half"), ("third", "Third")], _model.Show.AreaWidth, v => Do(new { c = "area.set", width = v }));
        Choice("Side", [("left", "Left"), ("center", "Center"), ("right", "Right")], _model.Show.AreaSide, v => Do(new { c = "area.set", side = v }))
            .IsEnabled = _model.Show.AreaWidth != "full";
        Layers();
        Midi();
        Remote();
        if (_model.Options is { } options)
        {
            WebPage(options);
            Heading("Notices");
            Switch("Show notification text", options.Notify, on => Set(o => o with { Notify = on }));
        }
        Heading("Output");
        var screens = MainWindow.Screens().Select(s => (s.Name, s.Name)).Prepend(("", "Last display")).ToList();
        if (screens.All(s => s.Item1 != window.OutputScreen)) screens.Add((window.OutputScreen, window.OutputScreen + " (unplugged)"));
        Choice("Screen", screens, window.OutputScreen, v => { window.OutputScreen = v; window.Sync(); });
    }

    private void Do(object command) => window.Do(command);
    private void Set(Func<Options, Options> edit) { _model.SetOptions(edit); window.Sync(); }
    private void Add(UIElement element) => Panel.Children.Add(element);
    private void Heading(string text) => Add(new TextBlock { Text = text, FontWeight = Microsoft.UI.Text.FontWeights.SemiBold, Margin = new(0, 12, 0, 0) });
    private void Text(string text, bool error = false)
    {
        var block = new TextBlock { Text = text, TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
        if (error) block.Foreground = new SolidColorBrush(Colors.OrangeRed);
        Add(block);
    }

    private static Button Press(string label, Action action, string? name = null)
    {
        var button = new Button { Content = label };
        if (name != null)
        {
            AutomationProperties.SetName(button, name);
            ToolTipService.SetToolTip(button, name);
        }
        button.Click += (_, _) => action();
        return button;
    }

    private ComboBox Choice(string header, IEnumerable<(string Value, string Label)> items, string current, Action<string> pick)
    {
        var box = new ComboBox { Header = header, HorizontalAlignment = HorizontalAlignment.Stretch };
        foreach (var (value, label) in items)
        {
            var item = new ComboBoxItem { Content = label, Tag = value };
            box.Items.Add(item);
            if (value == current) box.SelectedItem = item;
        }
        box.SelectionChanged += (_, _) => { if (box.SelectedItem is ComboBoxItem { Tag: string v }) pick(v); };
        Add(box);
        return box;
    }

    private void Switch(string label, bool on, Action<bool> set, bool enabled = true)
    {
        var box = new CheckBox { Content = label, IsChecked = on, IsEnabled = enabled };
        box.Click += (_, _) => set(box.IsChecked == true);
        Add(box);
    }

    private void Background()
    {
        var bg = _model.Show.Background;
        var mode = bg?.Mode == "live" ? "camera" : bg?.Mode ?? "blank";
        Heading("Background");
        Choice("Show", [("blank", "Color"), ("image", "Picture"), ("camera", "Camera")], mode, next =>
        {
            if (next == "camera") { _model.FindCameras(); _model.UseCamera(_model.CameraName); window.Sync(); }
            else if (next == "image") Pick(_model.PictureBackground);
            else { _model.UseColor("#000000"); window.Sync(); }
        });
        if (mode == "blank")
        {
            var picker = new ColorPicker { IsAlphaEnabled = false, Color = Parse(bg?.Color ?? "#000000") };
            picker.ColorChanged += (_, e) => { _model.UseColor(Hex(e.NewColor)); window.Sync(); };
            Add(new Button { Content = "Background color…", Flyout = new Flyout { Content = picker } });
            return;
        }
        if (mode == "camera")
            Choice("Camera", _model.Cameras.Select(c => (c, c)), _model.CameraName, v => { _model.UseCamera(v); window.Sync(); });
        else Add(Press("Choose picture…", () => Pick(_model.PictureBackground)));
        Choice("Fit", [("contain", "Fit"), ("cover", "Fill"), ("crop", "Crop"), ("fill", "Stretch")], bg?.Fit ?? "contain",
               v => Do(new { c = "background.set", fit = v }));
        if (bg?.Fit == "crop")
            Choice("Keep", new[] { "left", "center", "right", "top", "bottom" }.Select(v => (v, char.ToUpper(v[0]) + v[1..])), bg.Crop ?? "center",
                   v => Do(new { c = "background.set", crop = v }));
    }

    private async void Pick(Action<string> use)
    {
        var picker = new FileOpenPicker();
        WinRT.Interop.InitializeWithWindow.Initialize(picker, window.Handle);
        foreach (var type in new[] { ".png", ".jpg", ".jpeg" }) picker.FileTypeFilter.Add(type);
        if (await picker.PickSingleFileAsync() is { } file) use(file.Path);
        window.Sync();
    }

    private void Layers()
    {
        Heading("Layers");
        var all = _model.Show.Layers;
        // Top of the list is the front of the picture.
        for (var i = all.Count - 1; i >= 0; i--)
        {
            var (layer, index) = (all[i], i);
            Text(layer.Name);
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
            void Update(string key, object value) => Do(new Dictionary<string, object> { ["c"] = "layer.update", ["id"] = layer.Id, [key] = value });
            row.Children.Add(Press(layer.Visible ? "Shown" : "Hidden", () => Update("visible", !layer.Visible), $"Show {layer.Name}"));
            row.Children.Add(Press(layer.Locked ? "Locked" : "Lock", () => Update("locked", !layer.Locked), $"Lock {layer.Name}"));
            if (layer.Type != "background")
            {
                var up = Press("↑", () => Do(new { c = "layer.move", id = layer.Id, index = index + 1 }), $"Move {layer.Name} forward");
                var down = Press("↓", () => Do(new { c = "layer.move", id = layer.Id, index = index - 1 }), $"Move {layer.Name} back");
                up.IsEnabled = index < all.Count - 1;
                down.IsEnabled = index > 1;
                row.Children.Add(up);
                row.Children.Add(down);
            }
            if (layer.Type == "image")
            {
                var remove = Press("Remove", () => Do(new { c = "layer.remove", id = layer.Id }), $"Remove {layer.Name}");
                remove.IsEnabled = !layer.Locked;
                row.Children.Add(remove);
            }
            Add(row);
            var opacity = new Slider { Minimum = 0, Maximum = 1, StepFrequency = 0.01, Value = layer.Opacity, IsEnabled = !layer.Locked };
            AutomationProperties.SetName(opacity, $"{layer.Name} opacity");
            opacity.ValueChanged += (_, e) => Do(new { c = "layer.update", id = layer.Id, opacity = e.NewValue });
            Add(opacity);
        }
        Add(Press("Add picture…", () => Pick(_model.AddPictureLayer)));
    }

    /// <summary>As 1.x writes it: C4 (60).</summary>
    private static string Note(byte? note)
    {
        if (note is not { } n) return "none";
        string[] names = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
        return $"{names[n % 12]}{n / 12 - 1} ({n})";
    }

    private void Midi()
    {
        if (_model.Midi is not { } midi) return;
        Heading("MIDI");
        var inputs = midi.Inputs.Select(n => (n, n)).Prepend(("", "All inputs")).ToList();
        if (midi.Input != "" && !midi.Inputs.Contains(midi.Input)) inputs.Add((midi.Input, midi.Input + " (not found, using all)"));
        Choice("Input", inputs, midi.Input, v => { _model.MidiSelect(v); window.Sync(); });
        Text("Last note: " + Note(midi.LastNote));
        if (midi.Error != "") Text(midi.Error, error: true);
        Switch("Show notes", _showNotes, on => { _showNotes = on; Build(); });
        if (!_showNotes) return;
        foreach (var action in midi.Actions)
        {
            Text($"{action.Label}: {Note(action.Note)}");
            var learning = midi.Learning == action.Id;
            var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
            row.Children.Add(Press(learning ? "Play a note…" : "Learn", () => { _model.MidiLearn(learning ? "" : action.Id); window.Sync(); },
                                   learning ? $"Stop learning {action.Label}" : $"Learn {action.Label}"));
            var unassign = Press("Unassign", () => { _model.MidiUnbind(action.Id); window.Sync(); }, $"Unassign {action.Label}");
            unassign.IsEnabled = action.Note != null;
            row.Children.Add(unassign);
            Add(row);
        }
    }

    private void Remote()
    {
        if (_model.Remote is not { } remote) return;
        Heading("Web remote");
        Switch("Draw from a phone or iPad", remote.On, on => { _model.SetRemote(on); window.Sync(); });
        if (remote.Error != "") Text(remote.Error, error: true);
        if (!remote.On) return;
        if (remote.Urls.FirstOrDefault() is not { } url)
        {
            if (remote.Error == "") Text("Not on a network.");
            return;
        }
        Add(QrCode(url));
        foreach (var address in remote.Urls) Text(address);
        Text("PIN: " + (remote.Pin == "" ? "the one set before" : remote.Pin));
        Add(Press("New PIN", () => { _model.SetRemotePin(""); window.Sync(); }));
        var pin = new TextBox { Header = "Set PIN", PlaceholderText = "4 to 8 digits" };
        void SetPin()
        {
            if (pin.Text == "") return;
            _model.SetRemotePin(pin.Text);
            pin.Text = "";
            // Off the field, so the panel is rebuilt with the new PIN.
            window.Canvas.Focus(FocusState.Programmatic);
            window.Sync();
        }
        pin.KeyDown += (_, e) => { if (e.Key == VirtualKey.Enter) SetPin(); };
        Add(pin);
        Add(Press("Set", SetPin, "Set PIN"));
        Text($"Connected: {remote.Viewers}");
    }

    private void WebPage(Options options)
    {
        var inside = new StackPanel { Spacing = 8 };
        var expander = new Expander
        {
            Header = "Web page", Content = inside, IsExpanded = _showPage,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
        };
        expander.Expanding += (_, _) => _showPage = true;
        expander.Collapsed += (_, _) => _showPage = false;

        var port = new TextBox { Header = "Port", Text = options.Port.ToString(CultureInfo.InvariantCulture) };
        void SetPort()
        {
            if (ushort.TryParse(port.Text, out var p) && p != _model.Options?.Port) Set(o => o with { Port = p });
        }
        port.LostFocus += (_, _) => SetPort();
        port.KeyDown += (_, e) => { if (e.Key == VirtualKey.Enter) window.Canvas.Focus(FocusState.Programmatic); };
        inside.Children.Add(port);

        var side = new ComboBox { Header = "Notes side", ItemsSource = new[] { "right", "left", "top", "bottom" }, SelectedItem = options.NotesSide };
        side.SelectionChanged += (_, _) => { if (side.SelectedItem is string s) Set(o => o with { NotesSide = s }); };
        inside.Children.Add(side);

        void Check(string label, bool on, Action<bool> set, bool enabled = true)
        {
            var box = new CheckBox { Content = label, IsChecked = on, IsEnabled = enabled };
            box.Click += (_, _) => set(box.IsChecked == true);
            inside.Children.Add(box);
        }
        inside.Children.Add(new TextBlock { Text = "Pens on the page" });
        for (var i = 0; i < Model.Pens.Length; i++)
        {
            var pen = (uint)i;
            Check(Model.Pens[i], options.WebPens.Contains(pen),
                  on => Set(o => o with { WebPens = on ? [.. o.WebPens, pen] : [.. o.WebPens.Where(p => p != pen)] }),
                  !(options.WebPens.Length == 1 && options.WebPens[0] == pen));
        }
        inside.Children.Add(new TextBlock { Text = "Tools on the page" });
        foreach (var (id, label) in WebTools)
            Check(label, options.WebTools.Contains(id),
                  on => Set(o => o with { WebTools = on ? [.. o.WebTools, id] : [.. o.WebTools.Where(t => t != id)] }));
        Add(expander);
    }

    private static Image QrCode(string text)
    {
        using var data = new QRCodeGenerator().CreateQrCode(text, QRCodeGenerator.ECCLevel.M);
        var bitmap = new BitmapImage();
        bitmap.SetSource(new MemoryStream(new PngByteQRCode(data).GetGraphic(6)).AsRandomAccessStream());
        var image = new Image { Source = bitmap, Width = 180, Height = 180 };
        AutomationProperties.SetName(image, "QR code for " + text);
        return image;
    }
}
