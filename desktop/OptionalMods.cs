using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.RegularExpressions;

namespace MediaChat;

internal static class OptionalMods
{
    private static readonly Regex IdPattern = new(@"\A[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\z", RegexOptions.CultureInvariant);

    internal static bool ValidGroupId(string id) => id != null && IdPattern.IsMatch(id);

    internal static HashSet<string> Expand(Pack pack, IEnumerable<string> selectedIds)
    {
        var all = (pack?.optionalGroups ?? Array.Empty<OptionalModGroup>()).SelectMany(g => g.mods)
            .ToDictionary(m => m.id, StringComparer.OrdinalIgnoreCase);
        var selected = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var pending = new Stack<string>((selectedIds ?? Array.Empty<string>()).Where(all.ContainsKey));
        while (pending.Count > 0)
        {
            var id = pending.Pop();
            if (!selected.Add(id)) continue;
            foreach (var required in all[id].requires ?? Array.Empty<string>()) pending.Push(required);
        }
        return selected;
    }

    internal static Pack Select(Pack pack, IEnumerable<string> selectedIds)
    {
        Installer.Validate(pack);
        var expanded = Expand(pack, selectedIds);
        return new Pack
        {
            name = pack.name,
            releaseId = pack.releaseId,
            version = pack.version,
            neoForgeVersion = pack.neoForgeVersion,
            mods = pack.mods.Concat((pack.optionalGroups ?? Array.Empty<OptionalModGroup>())
                .SelectMany(g => g.mods).Where(m => expanded.Contains(m.id))).ToArray(),
            files = pack.files,
            optionalGroups = Array.Empty<OptionalModGroup>()
        };
    }

    internal static string[] InferLegacy(Pack pack, Storage storage, string folder)
    {
        var managed = storage.Managed(folder);
        var matched = new List<string>();
        foreach (var mod in (pack?.optionalGroups ?? Array.Empty<OptionalModGroup>()).SelectMany(g => g.mods))
        {
            var relative = Installer.RelativePath(mod, true);
            if (managed.TryGetValue(relative, out var saved) && saved != Installer.DeletedByUser)
                matched.Add(mod.id);
        }
        return matched.ToArray();
    }
}
