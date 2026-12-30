using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.Storage;
using Windows.Storage.FileProperties;

namespace MediaChat;

public sealed class LauncherPictogram : Grid
{
    private const int Size = 20;
    private readonly FontIcon fallback = new() { Glyph = "\uE7FC", FontSize = 15 };
    private readonly Image image = new() { Visibility = Visibility.Collapsed };
    private XamlRoot root;
    private uint requestedSize;
    private int request;

    public static readonly DependencyProperty ExecutablePathProperty = DependencyProperty.Register(
        nameof(ExecutablePath), typeof(string), typeof(LauncherPictogram),
        new PropertyMetadata(null, (sender, _) => ((LauncherPictogram)sender).LoadIcon()));

    public string ExecutablePath
    {
        get => (string)GetValue(ExecutablePathProperty);
        set => SetValue(ExecutablePathProperty, value);
    }

    public LauncherPictogram()
    {
        Width = Height = Size;
        VerticalAlignment = VerticalAlignment.Center;
        AutomationProperties.SetAccessibilityView(this, AccessibilityView.Raw);
        Children.Add(fallback);
        Children.Add(image);
        Loaded += (_, _) =>
        {
            root = XamlRoot;
            root.Changed += OnRootChanged;
            LoadIcon();
        };
        Unloaded += (_, _) =>
        {
            if (root != null) root.Changed -= OnRootChanged;
            root = null;
            request++;
        };
    }

    private uint IconSize => (uint)Math.Clamp(Math.Ceiling(Size * root.RasterizationScale), Size, 128);

    private void OnRootChanged(XamlRoot sender, XamlRootChangedEventArgs args)
    {
        if (root == sender && requestedSize != IconSize) LoadIcon();
    }

    private async void LoadIcon()
    {
        if (root == null) return;
        var current = ++request;
        requestedSize = IconSize;
        image.Source = null;
        image.Visibility = Visibility.Collapsed;
        fallback.Visibility = Visibility.Visible;
        var path = ExecutablePath;
        if (string.IsNullOrEmpty(path)) return;
        try
        {
            var file = await StorageFile.GetFileFromPathAsync(path);
            if (current != request) return;
            using var thumbnail = await file.GetThumbnailAsync(ThumbnailMode.ListView, requestedSize, ThumbnailOptions.None);
            if (current != request || thumbnail == null || thumbnail.Size == 0) return;
            var bitmap = new BitmapImage();
            await bitmap.SetSourceAsync(thumbnail);
            if (current != request) return;
            image.Source = bitmap;
            image.Visibility = Visibility.Visible;
            fallback.Visibility = Visibility.Collapsed;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or COMException or ArgumentException or NotSupportedException)
        {
        }
    }
}
