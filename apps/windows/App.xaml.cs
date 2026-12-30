using Microsoft.UI.Xaml;

namespace ScreenDisplay;

public partial class App : Application
{
    private MainWindow? _window;

    public App()
    {
        InitializeComponent();
        // An unattended check must end with the reason, not a silent exit.
        UnhandledException += (_, e) => Proof.Crashed(e.Exception);
    }

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
        _window = new MainWindow();
        _window.Activate();
        Proof.StartIfAsked(_window);
    }
}
