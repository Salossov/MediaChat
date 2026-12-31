using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace MediaChat;

internal static class OptionalModsDialog
{
    internal static async Task<string[]> ShowAsync(
        XamlRoot xamlRoot,
        OptionalModGroup[] groups,
        IEnumerable<string> selectedIds,
        CancellationToken cancellationToken = default,
        Func<Mod, CancellationToken, Task<byte[]>> loadIcon = null)
    {
        groups ??= Array.Empty<OptionalModGroup>();
        var known = new HashSet<string>(groups.SelectMany(group => group.mods).Select(mod => mod.id),
            StringComparer.OrdinalIgnoreCase);
        var explicitSelection = new HashSet<string>((selectedIds ?? Array.Empty<string>()).Where(known.Contains),
            StringComparer.OrdinalIgnoreCase);
        var modRows = new Dictionary<string, ModRow>(StringComparer.OrdinalIgnoreCase);
        var groupChecks = new Dictionary<string, CheckBox>(StringComparer.OrdinalIgnoreCase);
        bool updating = false;

        var groupList = new StackPanel { Spacing = 10 };
        var dialog = new ContentDialog
        {
            XamlRoot = xamlRoot,
            Title = DesktopUiText.Translate("Необязательные моды", "Optional mods"),
            PrimaryButtonText = DesktopUiText.Translate("Применить", "Apply"),
            CloseButtonText = DesktopUiText.Translate("Отмена", "Cancel"),
            DefaultButton = ContentDialogButton.Primary,
            Content = new StackPanel
            {
                Spacing = 12,
                Children =
                {
                    new TextBlock
                    {
                        Text = DesktopUiText.Translate(
                            "Выберите группу или отдельные моды. Обязательные зависимости включатся автоматически.",
                            "Select a group or individual mods. Required dependencies are enabled automatically."),
                        TextWrapping = TextWrapping.Wrap
                    },
                    new ScrollViewer
                    {
                        Content = groupList,
                        MaxHeight = 460,
                        VerticalScrollBarVisibility = ScrollBarVisibility.Auto
                    }
                }
            }
        };

        foreach (var group in groups)
        {
            var groupPanel = new StackPanel { Spacing = 4 };
            var groupCheck = new CheckBox
            {
                Content = group.name + " (" + group.mods.Length + ")",
                IsThreeState = true,
                Margin = new Thickness(0, 4, 0, 0)
            };
            groupChecks[group.id] = groupCheck;
            groupPanel.Children.Add(groupCheck);
            foreach (var mod in group.mods)
            {
                var row = CreateModRow(mod);
                var check = row.Check;
                modRows[mod.id] = row;
                groupPanel.Children.Add(row.Layout);
                check.Checked += UpdateModSelection;
                check.Unchecked += UpdateModSelection;

                void UpdateModSelection(object sender, RoutedEventArgs args)
                {
                    if (updating || !check.IsEnabled) return;
                    if (check.IsChecked == true) explicitSelection.Add(mod.id);
                    else explicitSelection.Remove(mod.id);
                    RefreshChecks();
                }
            }
            groupCheck.Click += (_, _) => ToggleGroup(group);
            groupList.Children.Add(new Border
            {
                Padding = new Thickness(12, 8, 12, 8),
                CornerRadius = new CornerRadius(8),
                Background = (Brush)Application.Current.Resources["ControlFillColorSecondaryBrush"],
                Child = groupPanel
            });
        }

        void ToggleGroup(OptionalModGroup group)
        {
            if (updating) return;
            var selected = OptionalMods.Expand(new Pack { optionalGroups = groups }, explicitSelection);
            var enabled = group.mods.Any(mod => !selected.Contains(mod.id));
            foreach (var mod in group.mods)
            {
                if (!enabled) explicitSelection.Remove(mod.id);
                else if (!selected.Contains(mod.id)) explicitSelection.Add(mod.id);
            }
            RefreshChecks();
        }

        void RefreshChecks()
        {
            var selected = OptionalMods.Expand(new Pack { optionalGroups = groups }, explicitSelection);
            updating = true;
            try
            {
                foreach (var group in groups)
                {
                    var selectedCount = group.mods.Count(mod => selected.Contains(mod.id));
                    var groupCheck = groupChecks[group.id];
                    groupCheck.IsChecked = selectedCount == 0 ? false : selectedCount == group.mods.Length ? true : null;
                    groupCheck.IsEnabled = selectedCount != group.mods.Length || group.mods.Any(mod => explicitSelection.Contains(mod.id));
                    foreach (var mod in group.mods)
                    {
                        var row = modRows[mod.id];
                        var isExplicit = explicitSelection.Contains(mod.id);
                        var isRequired = selected.Contains(mod.id) && !isExplicit;
                        row.Check.IsChecked = selected.Contains(mod.id);
                        row.Check.IsEnabled = !isRequired;
                        row.Lock.Visibility = isRequired ? Visibility.Visible : Visibility.Collapsed;
                        AutomationProperties.SetHelpText(row.Check,
                            isRequired ? DesktopUiText.Translate("Обязательная зависимость", "Required dependency") : "");
                    }
                }
            }
            finally { updating = false; }
        }

        RefreshChecks();
        cancellationToken.ThrowIfCancellationRequested();
        using var cancellation = cancellationToken.Register(() =>
            dialog.DispatcherQueue.TryEnqueue(() => dialog.Hide()));
        using var assetLifetime = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        assetLifetime.CancelAfter(TimeSpan.FromSeconds(15));
        var shown = dialog.ShowAsync();
        var assets = LoadAssetsAsync(modRows.Values.ToArray(), loadIcon, assetLifetime.Token);
        ContentDialogResult result;
        try { result = await shown; }
        finally
        {
            assetLifetime.Cancel();
            await assets;
        }
        cancellationToken.ThrowIfCancellationRequested();
        return result == ContentDialogResult.Primary
            ? explicitSelection.OrderBy(id => id, StringComparer.Ordinal).ToArray()
            : null;
    }

    private sealed record ModRow(Mod Mod, string ProjectId, Grid Layout, CheckBox Check, TextBlock Title,
        FontIcon Lock, Image Pictogram, FontIcon Fallback);

    private static ModRow CreateModRow(Mod mod)
    {
        var layout = new Grid { MinHeight = 38, ColumnSpacing = 8, Margin = new Thickness(14, 0, 0, 0) };
        layout.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(28) });
        layout.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(28) });
        layout.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        layout.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        layout.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        layout.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(28) });

        var check = new CheckBox { MinWidth = 0, Padding = new Thickness(0), VerticalAlignment = VerticalAlignment.Center };
        var name = OptionalModAssets.Title(mod);
        AutomationProperties.SetName(check, name);
        layout.Children.Add(check);

        var fallback = new FontIcon { Glyph = "\uE7FC", FontSize = 14 };
        var image = new Image { Visibility = Visibility.Collapsed, Stretch = Stretch.UniformToFill };
        var icon = new Border
        {
            Width = 28, Height = 28, VerticalAlignment = VerticalAlignment.Center, CornerRadius = new CornerRadius(5),
            Background = (Brush)Application.Current.Resources["ControlFillColorTertiaryBrush"],
            Child = new Grid { Children = { fallback, image } }
        };
        Grid.SetColumn(icon, 1);
        layout.Children.Add(icon);

        var title = new TextBlock { Text = name, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
        ToolTipService.SetToolTip(title, name);
        Grid.SetColumn(title, 2);
        layout.Children.Add(title);

        var locked = new FontIcon { Glyph = "\uE72E", FontSize = 12, Visibility = Visibility.Collapsed };
        var requiredLabel = DesktopUiText.Translate("Обязательная зависимость", "Required dependency");
        ToolTipService.SetToolTip(locked, requiredLabel);
        AutomationProperties.SetName(locked, requiredLabel);
        Grid.SetColumn(locked, 3);
        layout.Children.Add(locked);

        if (OptionalModAssets.Label(mod.version, 48) is { } version)
        {
            var versionLabel = new TextBlock
            {
                Text = version, FontSize = 12, VerticalAlignment = VerticalAlignment.Center,
                Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"],
                MaxWidth = 104, TextTrimming = TextTrimming.CharacterEllipsis
            };
            ToolTipService.SetToolTip(versionLabel, version);
            AutomationProperties.SetName(versionLabel, DesktopUiText.Translate("Версия ", "Version ") + version);
            Grid.SetColumn(versionLabel, 4);
            layout.Children.Add(versionLabel);
        }

        var projectId = OptionalModAssets.ProjectId(mod);
        if (projectId != null)
        {
            var link = new HyperlinkButton
            {
                Width = 28, MinWidth = 0, Height = 28, MinHeight = 0, Padding = new Thickness(0),
                VerticalAlignment = VerticalAlignment.Center, HorizontalContentAlignment = HorizontalAlignment.Center,
                NavigateUri = new Uri("https://modrinth.com/mod/" + projectId),
                Content = new FontIcon { Glyph = "\uE8A7", FontSize = 13 }
            };
            var openModrinthLabel = DesktopUiText.Translate("Открыть на Modrinth", "Open on Modrinth");
            AutomationProperties.SetName(link, openModrinthLabel);
            ToolTipService.SetToolTip(link, openModrinthLabel);
            Grid.SetColumn(link, 5);
            layout.Children.Add(link);
        }

        return new ModRow(mod, projectId, layout, check, title, locked, image, fallback);
    }

    private static async Task LoadAssetsAsync(ModRow[] rows, Func<Mod, CancellationToken, Task<byte[]>> loadIcon,
        CancellationToken ct)
    {
        try
        {
            var embedded = rows.Where(HasEmbeddedIcon).ToArray();
            await LoadRowsAsync(embedded, row => ShowIconAsync(row, null, loadIcon));
            await LoadProjectsAsync();

            async Task LoadProjectsAsync()
            {
                var external = rows.Where(row => row.ProjectId != null && (row.Pictogram.Source == null ||
                    OptionalModAssets.Label(row.Mod.title, 160) == null)).ToArray();
                var projects = await OptionalModAssets.ProjectsAsync(external.Select(row => row.ProjectId), ct);
                await LoadRowsAsync(external, async row =>
                {
                    if (!projects.TryGetValue(row.ProjectId, out var project)) return;
                    if (OptionalModAssets.Label(row.Mod.title, 160) == null && project.Title is { } title)
                    {
                        row.Title.Text = title;
                        ToolTipService.SetToolTip(row.Title, title);
                        AutomationProperties.SetName(row.Check, title);
                    }
                    if (row.Pictogram.Source == null) await ShowIconAsync(row, project.Icon, null);
                });
            }

            bool HasEmbeddedIcon(ModRow row) => loadIcon != null && !string.IsNullOrEmpty(row.Mod.iconUrl);

            async Task ShowIconAsync(ModRow row, Uri url, Func<Mod, CancellationToken, Task<byte[]>> source)
            {
                var icon = await OptionalModAssets.IconAsync(row.Mod, url, source, ct);
                if (icon == null || ct.IsCancellationRequested) return;
                row.Pictogram.Source = icon;
                row.Pictogram.Visibility = Visibility.Visible;
                row.Fallback.Visibility = Visibility.Collapsed;
            }

            Task LoadRowsAsync(ModRow[] targets, Func<ModRow, Task> populate)
            {
                const int workers = 4;
                return Task.WhenAll(Enumerable.Range(0, Math.Min(targets.Length, workers)).Select(LoadAsync));

                async Task LoadAsync(int start)
                {
                    for (var index = start; index < targets.Length; index += workers)
                    {
                        ct.ThrowIfCancellationRequested();
                        await populate(targets[index]);
                    }
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
    }
}
