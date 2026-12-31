namespace MediaChat;

internal static class DesktopUiText
{
    internal static string Language { get; set; } = "ru";

    internal static string Translate(string russian, string english) =>
        Language == "en" ? english : russian;
}
