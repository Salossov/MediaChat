package dev.mediachat.client;

import com.google.common.net.InetAddresses;
import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import net.minecraft.client.gui.screens.multiplayer.JoinMultiplayerScreen;
import net.minecraft.client.gui.screens.multiplayer.ServerSelectionList;
import net.minecraft.client.multiplayer.ServerData;
import net.minecraft.client.multiplayer.resolver.ServerAddress;

final class TrustedServerList {
    private TrustedServerList() {}

    static void addMissing(JoinMultiplayerScreen screen) {
        var servers = screen.getServers();
        if (servers == null) return;
        var configured = BrokerBridge.configuredServers();
        if (configured.isEmpty()) return;

        List<String> existing = new ArrayList<>(servers.size());
        for (int i = 0; i < servers.size(); i++) existing.add(servers.get(i).ip);
        var missing = missingAddresses(existing, configured);
        if (missing.isEmpty()) return;

        for (String address : missing) {
            if (servers.unhide(address) == null) {
                String name = configured.size() == 1 ? "MediaChat" : "MediaChat (" + address + ")";
                servers.add(new ServerData(name, address, ServerData.Type.OTHER), false);
            }
        }
        servers.save();
        for (var child : screen.children()) {
            if (child instanceof ServerSelectionList list) {
                list.updateOnlineServers(servers);
                break;
            }
        }
    }

    static List<String> missingAddresses(List<String> existing, List<String> configured) {
        var known = new HashSet<String>();
        for (String address : existing) {
            String key = addressKey(address);
            if (key != null) known.add(key);
        }
        List<String> missing = new ArrayList<>();
        for (String address : configured) {
            String key = addressKey(address);
            if (key != null && known.add(key)) missing.add(address.strip());
        }
        return missing;
    }

    private static String addressKey(String address) {
        if (address == null || !ServerAddress.isValidAddress(address.strip())) return null;
        var parsed = ServerAddress.parseString(address.strip());
        String host = parsed.getHost().toLowerCase(Locale.ROOT);
        if (host.endsWith(".")) host = host.substring(0, host.length() - 1);
        if (host.isEmpty() || parsed.getPort() < 1) return null;
        if (InetAddresses.isInetAddress(host)) host = InetAddresses.toAddrString(InetAddresses.forString(host));
        return host + "/" + parsed.getPort();
    }
}
