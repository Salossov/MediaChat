using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Windows.Graphics.Imaging;

namespace MediaChat;

public sealed class InstancePictogram : Grid
{
    private const int Size = 20;
    private const int MaxIconBytes = 1024 * 1024;
    private const uint MaxPixelDimension = 2048;
    private static readonly HashSet<string> AllowedExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".png", ".jpg", ".jpeg", ".webp", ".ico", ".bmp"
    };

    private readonly FontIcon fallback = new() { Glyph = "\uE7FC", FontSize = 15 };
    private readonly Image image = new() { Stretch = Stretch.Uniform, Visibility = Visibility.Collapsed };
    private XamlRoot root;
    private CancellationTokenSource pendingLoad;
    private uint requestedSize;
    private int request;

    public static readonly DependencyProperty IconPathProperty = DependencyProperty.Register(
        nameof(IconPath), typeof(string), typeof(InstancePictogram),
        new PropertyMetadata(null, (sender, _) => ((InstancePictogram)sender).LoadIcon()));

    public string IconPath
    {
        get => (string)GetValue(IconPathProperty);
        set => SetValue(IconPathProperty, value);
    }

    public InstancePictogram()
    {
        Width = Height = Size;
        VerticalAlignment = VerticalAlignment.Center;
        AutomationProperties.SetAccessibilityView(this, AccessibilityView.Raw);
        Children.Add(fallback);
        Children.Add(image);
        Loaded += (_, _) =>
        {
            if (root != null) root.Changed -= OnRootChanged;
            root = XamlRoot;
            if (root != null) root.Changed += OnRootChanged;
            LoadIcon();
        };
        Unloaded += (_, _) =>
        {
            if (root != null) root.Changed -= OnRootChanged;
            root = null;
            CancelPending();
            ResetToFallback();
        };
    }

    private uint IconSize => (uint)Math.Clamp(Math.Ceiling(Size * Math.Max(1.0, root.RasterizationScale)), Size, 128);

    private void OnRootChanged(XamlRoot sender, XamlRootChangedEventArgs args)
    {
        if (root == sender && requestedSize != IconSize) LoadIcon();
    }

    private void CancelPending()
    {
        request++;
        var previous = pendingLoad;
        pendingLoad = null;
        previous?.Cancel();
    }

    private void ResetToFallback()
    {
        image.Source = null;
        image.Visibility = Visibility.Collapsed;
        fallback.Visibility = Visibility.Visible;
    }

    private async void LoadIcon()
    {
        if (root == null) return;
        CancelPending();
        var current = request;
        var targetSize = IconSize;
        requestedSize = targetSize;
        ResetToFallback();

        var rawPath = IconPath;
        if (!LooksLikeLocalImagePath(rawPath)) return;

        var cts = new CancellationTokenSource();
        pendingLoad = cts;
        var ct = cts.Token;

        try
        {
            var bytes = await Task.Run(() => ReadLocalIconBytes(rawPath, ct), ct);
            if (current != request || ct.IsCancellationRequested || bytes == null) return;

            var bitmap = await DecodeIconAsync(bytes, (int)targetSize, ct);
            if (current != request || ct.IsCancellationRequested || bitmap == null) return;

            image.Source = bitmap;
            image.Visibility = Visibility.Visible;
            fallback.Visibility = Visibility.Collapsed;
        }
        catch (Exception ex) when (ex is OperationCanceledException or IOException or UnauthorizedAccessException
            or COMException or ArgumentException or NotSupportedException)
        {
        }
        finally
        {
            if (ReferenceEquals(pendingLoad, cts)) pendingLoad = null;
            cts.Dispose();
        }
    }

    private static bool LooksLikeLocalImagePath(string value) =>
        !string.IsNullOrEmpty(value) && value.Length >= 5 &&
        char.IsAsciiLetter(value[0]) && value[1] == ':' &&
        (value[2] == '\\' || value[2] == '/') && value.IndexOf(':', 2) < 0 &&
        AllowedExtensions.Contains(Path.GetExtension(value));

    private static byte[] ReadLocalIconBytes(string rawPath, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var checkedPath = Paths.LocalFile(rawPath);
        if (!AllowedExtensions.Contains(Path.GetExtension(checkedPath))) return null;
        if ((File.GetAttributes(checkedPath) & FileAttributes.ReparsePoint) != 0) return null;

        using var stream = new FileStream(checkedPath, FileMode.Open, FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete);
        if (stream.Length is <= 0 or > MaxIconBytes) return null;

        using var buffer = new MemoryStream((int)stream.Length);
        var chunk = new byte[8192];
        int read;
        while ((read = stream.Read(chunk, 0, chunk.Length)) > 0)
        {
            ct.ThrowIfCancellationRequested();
            if (buffer.Length + read > MaxIconBytes) return null;
            buffer.Write(chunk, 0, read);
        }
        return buffer.Length > 0 ? buffer.ToArray() : null;
    }

    private static async Task<BitmapImage> DecodeIconAsync(byte[] bytes, int decodeSize, CancellationToken ct)
    {
        using var stream = new MemoryStream(bytes, false);
        using var random = stream.AsRandomAccessStream();
        var decoder = await BitmapDecoder.CreateAsync(random).AsTask(ct);
        if (decoder.PixelWidth is 0 or > MaxPixelDimension || decoder.PixelHeight is 0 or > MaxPixelDimension)
            return null;

        random.Seek(0);
        var bitmap = new BitmapImage();
        if (decoder.PixelWidth >= decoder.PixelHeight) bitmap.DecodePixelWidth = decodeSize;
        else bitmap.DecodePixelHeight = decodeSize;
        await bitmap.SetSourceAsync(random).AsTask(ct);
        return bitmap;
    }
}
