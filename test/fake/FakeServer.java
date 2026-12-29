import java.io.*;
import java.net.*;
import java.nio.file.*;
import java.util.*;

/** Behaves like a Minecraft server as far as the panel can tell */
public class FakeServer {
    static void log(String s) { System.out.println("[12:00:00] [Server thread/INFO]: " + s); }

    public static void main(String[] args) throws Exception {
        if (!Files.exists(Path.of("eula.txt")) || !Files.readString(Path.of("eula.txt")).contains("eula=true")) {
            log("You need to agree to the EULA in order to run the server. Go to eula.txt for more info.");
            return;
        }
        Properties p = new Properties();
        try (InputStream in = Files.newInputStream(Path.of("server.properties"))) { p.load(in); }
        log("Starting minecraft server version test");
        // Only this computer can connect, so Windows Firewall does not ask about the tests' temporary Java every time
        ServerSocket socket = new ServerSocket(Integer.parseInt(p.getProperty("server-port")), 50, InetAddress.getLoopbackAddress());
        log("Preparing level \"world\"");
        for (int i = 0; i <= 100; i += 50) { log("Preparing spawn area: " + i + "%"); Thread.sleep(80); }
        if (Files.exists(Path.of("fail-start"))) { log("java.lang.OutOfMemoryError: Java heap space"); System.exit(1); }
        log("Done (0.512s)! For help, type \"help\"");
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        boolean deaf = false;
        for (String line; (line = in.readLine()) != null; ) {
            if (line.equals("stop") && !deaf) {
                log("Stopping the server");
                Thread.sleep(150);
                Files.writeString(Path.of("saved"), "yes");
                log("Saving worlds");
                socket.close();
                return;
            }
            if (line.equals("deaf")) { deaf = true; log("Not listening any more"); }
            else if (line.equals("crash")) System.exit(3);
            else if (line.equals("motd")) log(p.getProperty("motd"));
            else if (line.equals("seed")) log("Seed: [" + p.getProperty("level-seed") + "]");
            else if (line.equals("memory")) log("Max " + Runtime.getRuntime().maxMemory() / (1024 * 1024 * 1024) + "G");
            else if (line.startsWith("say ")) log("[Server] " + line.substring(4));
            else if (line.equals("color")) log("\u001B[32mgreen\u001B[0m text");
            else log("Unknown or incomplete command");
        }
    }
}
