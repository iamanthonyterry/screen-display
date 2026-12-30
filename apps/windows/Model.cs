using System.Text.Json;
using uniffi.sd_ffi;

namespace ScreenDisplay;

// The parts of the engine's show the interface draws, read from its JSON.
sealed class ShowState
{
    public sealed class Drawing { public bool Hidden { get; set; } }
    public sealed class Layer
    {
        public string Id { get; set; } = "";
        public string Name { get; set; } = "";
        public string Type { get; set; } = "";
        public string? Mode { get; set; }
        public string? Color { get; set; }
        public string? File { get; set; }
        public string? Fit { get; set; }
        public string? Crop { get; set; }
        public double Opacity { get; set; } = 1;
        public bool Visible { get; set; } = true;
        public bool Locked { get; set; }
    }
    public sealed class Scene { public string Id { get; set; } = ""; public List<Layer> Layers { get; set; } = []; }
    public sealed class Source { public string Id { get; set; } = ""; public string? Device { get; set; } }

    public int Pen { get; set; }
    public double Size { get; set; } = 1;
    public string CustomColor { get; set; } = "#ff00ff";
    public string AreaWidth { get; set; } = "full";
    public string AreaSide { get; set; } = "left";
    public Drawing Ink { get; set; } = new();
    public string Program { get; set; } = "";
    public List<Scene> Scenes { get; set; } = [];
    public List<Source> Sources { get; set; } = [];

    public List<Layer> Layers => Scenes.FirstOrDefault(s => s.Id == Program)?.Layers ?? [];
    public Layer? Background => Layers.FirstOrDefault(l => l.Type == "background");
}

/// <summary>The app's side of the engine: commands go in, the show comes back.</summary>
sealed class Model
{
    public static readonly string[] Pens = ["Red marker", "Highlighter", "White chalk", "Neon cyan", "Green pen", "Blue brush", "Black pen", "Custom", "Eraser"];
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public readonly string Folder = Environment.GetEnvironmentVariable("SD_DATA")
        ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "screen-display-engine-dev");
    public readonly Engine? Engine;
    public ShowState Show { get; private set; } = new();
    public string Problem { get; set; } = "";
    /// <summary>What the engine could not do (camera, picture, NDI), asked for once a second.</summary>
    public string EngineProblem { get; private set; } = "";
    public MidiStatus? Midi { get; private set; }
    public RemoteStatus? Remote { get; private set; }
    public Options? Options { get; private set; }
    public string[] Cameras { get; private set; } = [];
    /// <summary>1.x's few words after an action, gone again after a moment.</summary>
    public string Notice { get; private set; } = "";
    private ulong _noticeCount;
    private DateTime _noticeUntil;
    private int _ticks;
    private bool _ndi;
    public bool Ndi { get => _ndi; set { _ndi = value; Engine?.SetNdi(value); } }

    public Model()
    {
        BringOver1x();
        try
        {
            Engine = new Engine(Folder);
            Refresh();
            Midi = Engine.MidiStatus();
            Remote = Engine.RemoteStatus();
            Options = Engine.Options();
            Cameras = Engine.Cameras();
        }
        catch (Exception e) { Problem = e.Message; }
    }

    /// <summary>Ten times a second: MIDI notes, the web remote and notices arrive on the engine's side.</summary>
    public void Tick()
    {
        if (Engine == null) return;
        _ticks++;
        if (_ticks % 10 == 0)
        {
            Remote = Engine.RemoteStatus();
            EngineProblem = Engine.Stats().Error;
        }
        // A device on the web remote draws and picks pens too.
        if (Remote?.Viewers > 0) Refresh();
        var midi = Engine.MidiStatus();
        if (midi.Heard != Midi?.Heard) Refresh();
        Midi = midi;
        var notice = Engine.Notice();
        if (notice.Count != _noticeCount)
        {
            _noticeCount = notice.Count;
            // A notice can follow a change the controls haven't seen, such as one from the web remote.
            Refresh();
            if (Options?.Notify == true)
            {
                Notice = notice.Text;
                _noticeUntil = DateTime.UtcNow.AddSeconds(1.2);
            }
        }
        if (DateTime.UtcNow > _noticeUntil) Notice = "";
    }

    private void Refresh()
    {
        if (Engine == null) return;
        try { Show = JsonSerializer.Deserialize<ShowState>(Engine.ShowJson(), Json) ?? Show; }
        catch (JsonException e) { Problem = "The show could not be read: " + e.Message; }
    }

    /// <summary>Drawing commands don't change anything the controls show, and reading the whole
    /// drawing back for every point would be wasted work.</summary>
    public void Send(object command, bool drawing = false)
    {
        if (Engine == null) return;
        try
        {
            Engine.Command(JsonSerializer.Serialize(command));
            Problem = "";
        }
        catch (Exception e) { Problem = e.Message; }
        if (!drawing) Refresh();
    }

    public void SetOptions(Func<Options, Options> edit)
    {
        if (Engine == null || Options == null) return;
        Engine.SetOptions(edit(Options));
        Options = Engine.Options();
        Remote = Engine.RemoteStatus();
        if (!Options.Notify) Notice = "";
    }

    public void SetRemote(bool on) { Engine?.RemoteSetOn(on); Remote = Engine?.RemoteStatus(); }
    public void SetRemotePin(string pin) { Engine?.RemoteSetPin(pin); Remote = Engine?.RemoteStatus(); }
    public void MidiLearn(string action) { Engine?.MidiLearn(action); Midi = Engine?.MidiStatus(); }
    public void MidiUnbind(string action) { Engine?.MidiUnbind(action); Midi = Engine?.MidiStatus(); }
    public void MidiSelect(string input) { Engine?.MidiSelect(input); Midi = Engine?.MidiStatus(); }
    public void FindCameras() => Cameras = Engine?.Cameras() ?? [];

    public string Message => Problem != "" ? Problem
        : EngineProblem.StartsWith("the camera") ? EngineProblem + ". To try again, choose Color, then Camera."
        : EngineProblem;

    public void UseColor(string hex) => Send(new { c = "background.set", mode = "blank", color = hex });

    public void UseCamera(string name)
    {
        var current = Show.Sources.FirstOrDefault(s => s.Id == "cam");
        if (current?.Device != name)
        {
            if (current != null) Send(new { c = "source.remove", id = "cam" });
            Send(new { c = "source.add", source = new { id = "cam", name = "Camera", kind = "camera", device = name } });
        }
        Send(new { c = "background.set", mode = "camera", source = "cam", fit = Show.Background?.Fit ?? "cover" });
    }

    /// <summary>The camera the show names; an imported 1.x show says "0", meaning the first one.</summary>
    public string CameraName
    {
        get
        {
            var device = Show.Sources.FirstOrDefault(s => s.Id == "cam")?.Device ?? "";
            return Cameras.Contains(device) ? device : Cameras.FirstOrDefault() ?? "";
        }
    }

    /// <summary>Copies a chosen picture into the data folder, where the show can name it.</summary>
    private string? CopyPicture(string path)
    {
        var file = $"img-{Guid.NewGuid().ToString("N")[..8]}{Path.GetExtension(path).ToLowerInvariant()}";
        try
        {
            var images = Path.Combine(Folder, "images");
            Directory.CreateDirectory(images);
            File.Copy(path, Path.Combine(images, file));
            return file;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            Problem = e.Message;
            return null;
        }
    }

    public void PictureBackground(string path)
    {
        if (CopyPicture(path) is { } file)
            Send(new { c = "background.set", mode = "image", file, fit = Show.Background?.Fit ?? "cover" });
    }

    public void AddPictureLayer(string path)
    {
        if (CopyPicture(path) is not { } file) return;
        var id = "p" + Guid.NewGuid().ToString("N")[..8];
        var name = Path.GetFileNameWithoutExtension(path);
        // Placed in the middle at half size; "contain" keeps its shape inside that box.
        Send(new { c = "layer.add", layer = new { id, name, type = "image", file, rect = new { x = 480, y = 270, w = 960, h = 540 } } });
    }

    /// <summary>This development build keeps a folder of its own, so the settings 1.x exports are
    /// copied into it at each start; the engine reads them only the first time. SD_1X names another
    /// 1.x folder, for trying it out.</summary>
    private void BringOver1x()
    {
        var other = Environment.GetEnvironmentVariable("SD_1X");
        if (Environment.GetEnvironmentVariable("SD_DATA") != null && other == null) return;
        var old = other ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "screen-display");
        var source = Path.Combine(old, "settings-export.json");
        if (!File.Exists(source)) return;
        try
        {
            Directory.CreateDirectory(Folder);
            File.Copy(source, Path.Combine(Folder, "settings-export.json"), true);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { Problem = e.Message; }
    }

    public void Quit()
    {
        try { Engine?.Stop(); }
        catch (Exception e) { System.Diagnostics.Trace.WriteLine("Screen Display could not save: " + e.Message); }
    }
}
