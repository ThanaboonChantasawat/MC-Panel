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
            Files.writeString(Path.of("eula.txt"), "eula=false\n");
            return;
        }
        Properties p = new Properties();
        try (InputStream in = Files.newInputStream(Path.of("server.properties"))) { p.load(in); }
        log("Starting minecraft server version test");
        if (Files.exists(Path.of("mods", "chunky-1.0.jar")) && Files.exists(Path.of("hates-chunky"))) { log("Something is wrong"); System.exit(1); }
        // Only this computer can connect, so Windows Firewall does not ask about the tests' temporary Java every time
        ServerSocket socket = new ServerSocket(Integer.parseInt(p.getProperty("server-port")), 50, InetAddress.getLoopbackAddress());
        log("Preparing level \"world\"");
        for (int i = 0; i <= 100; i += 50) { log("Preparing spawn area: " + i + "%"); Thread.sleep(80); }
        if (Files.exists(Path.of("fail-start"))) { log("java.lang.OutOfMemoryError: Java heap space"); System.exit(1); }
        log("Done (0.512s)! For help, type \"help\"");
        String level = p.getProperty("level-name", "world");
        Files.createDirectories(Path.of(level, "region"));
        if (!Files.exists(Path.of(level, "level.dat"))) Files.writeString(Path.of(level, "level.dat"), "level");
        Files.writeString(Path.of(level, "session.lock"), "lock");
        boolean saving = true;
        BufferedReader in = new BufferedReader(new InputStreamReader(System.in, "UTF-8"));
        boolean deaf = false;
        List<String> on = new ArrayList<>();
        List<String> packs = new ArrayList<>();
        Path packDir = Path.of(level, "datapacks");
        if (Files.isDirectory(packDir)) try (var all = Files.list(packDir)) { all.map(f -> f.getFileName().toString()).sorted().forEach(packs::add); }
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
            else if (line.equals("save-off")) { saving = false; log("Automatic saving is now disabled"); }
            else if (line.equals("save-on")) { saving = true; log("Automatic saving is now enabled"); }
            else if (line.equals("save-all flush")) {
                log("Saving the game (this may take a moment!)");
                if (Files.exists(Path.of("never-saves"))) continue;
                Files.writeString(Path.of(level, "flushed"), "yes");
                log("Saved the game");
            }
            else if (line.matches("(minecraft:)?list uuids")) log("There are " + on.size() + " of a max of 20 players online: " + String.join(", ", on));
            else if (line.startsWith("join ")) { on.add(line.substring(5) + " (00000000-0000-0000-0000-00000000000" + on.size() + ")"); log(line.substring(5) + " joined the game"); }
            else if (line.matches("minecraft:whitelist add \\w+")) log("Added " + line.substring(24) + " to the whitelist");
            else if (line.matches("minecraft:kick .*")) log("No player was found");
            else if (line.matches("minecraft:data get entity Mira Inventory")) log("Mira has the following entity data: [{count: 3, Slot: 0b, id: \"minecraft:stone\"}, {count: 1, Slot: 1b, id: \"create:wrench\", components: {\"minecraft:custom_name\": '{\"text\":\"It\\'s mine\"}'}}]");
            else if (line.matches("minecraft:data get entity Mira Pos")) log("Mira has the following entity data: [1.5d, 64.0d, -20.2d]");
            else if (line.matches("minecraft:data get entity \\w+ .*")) log("Found no elements matching x");
            else if (line.equals("minecraft:tick query")) { log("The game is running normally"); log("Target tick rate: 20.0 per second."); System.out.println("Average time per tick: 80.0ms (Target: 50.0ms)"); log("Percentiles: P50: 3.9ms P95: 7.5ms P99: 16.8ms, sample: 100"); }
            else if (line.startsWith("chunky ") && Files.exists(Path.of("no-chunky"))) log("Unknown or incomplete command, see below for error");
            else if (line.startsWith("chunky pattern ")) { Files.writeString(Path.of("chunky-said"), ", " + line, java.nio.file.StandardOpenOption.APPEND); log("[Chunky] Pattern changed to region."); }
            else if (line.startsWith("chunky world world")) log("[Chunky] World changed to world" + ".");
            else if (line.startsWith("chunky shape ")) { Files.writeString(Path.of("chunky-said"), line); log("[Chunky] Shape changed to square."); }
            else if (line.startsWith("chunky center ")) log("[Chunky] Center changed to 0, 0.");
            else if (line.startsWith("chunky radius ")) { Files.writeString(Path.of("chunky-said"), ", " + line, java.nio.file.StandardOpenOption.APPEND); log("[Chunky] Radius changed to 300."); }
            else if (line.startsWith("chunky quiet ")) log("[Chunky] Quiet interval set to 5 seconds.");
            else if (line.equals("chunky start")) { log("[Chunky] Task started in minecraft:overworld for the square region centered at 0, 0 with radius 300."); log("[Chunky] Task running for minecraft:overworld. Processed: 225 chunks (14.79%), ETA: 0:00:06, Rate: 198.1 cps, Current: 7, 19"); }
            else if (line.equals("chunky pause")) log("[Chunky] Task paused for minecraft:overworld.");
            else if (line.equals("chunky continue")) log("[Chunky] Task continuing for minecraft:overworld.");
            else if (line.equals("chunky-done")) log("[Chunky] Task finished for minecraft:overworld. Processed: 1521 chunks (100.00%), Total time: 0:00:03");
            else if (line.startsWith("leave ")) { String who = line.substring(6) + " "; on.removeIf(x -> x.startsWith(who)); log(line.substring(6) + " left the game"); }
            else if (line.matches("(minecraft:)?help")) for (String h : List.of("/whitelist (on|off|add)", "/gamemode <gamemode> [<target>]", "/execute (run|if)", "/bukkit:x [<args>]", "/spark [<args>]")) log(h);
            else if (line.matches("(minecraft:)?help whitelist")) for (String h : List.of("/whitelist on", "/whitelist off", "/whitelist add <targets>")) log(h);
            else if (line.matches("(minecraft:)?help whitelist add")) log("/whitelist add <targets>");
            else if (line.matches("(minecraft:)?help execute")) for (String h : List.of("/execute run", "/execute if block <pos> <block> -> execute")) log(h);
            else if (line.matches("(minecraft:)?help execute if")) log("/execute if block <pos> <block> -> execute");
            else if (line.equals("datapack list enabled")) {
                StringBuilder s = new StringBuilder("There are " + packs.size() + " data pack(s) enabled: [vanilla (built-in)]");
                for (String x : packs) s.append(", [file/" + x + " (world)]");
                log(s.toString());
            }
            else if (line.startsWith("datapack ")) {
                String name = line.replaceAll(".*\"file/(.*)\".*", "$1");
                if (line.startsWith("datapack disable")) { log("Disabling data pack [file/" + name + " (world)]"); packs.remove(name); }
                else { log("Enabling data pack [file/" + name + " (world)]"); packs.add(name); }
                log("Loaded 5 recipes");
                log("Loaded 9 advancements");
            }
            else if (line.equals("minecraft:reload") || line.equals("reload")) {
                log("Reloading!");
                try (var all = Files.list(packDir)) { all.map(f -> f.getFileName().toString()).filter(f -> !packs.contains(f)).sorted().forEach(packs::add); }
                if (Files.exists(packDir.resolve("Refused.zip"))) { log("Reload failed; keeping old data"); continue; }
                if (Files.exists(packDir.resolve("Half.zip"))) log("Couldn't parse data file half:x from half:recipe/x.json");
                log("Loaded 9 advancements");
            }
            else if (line.equals("saving")) log("saving is " + saving);
            else if (line.startsWith("build ")) Files.writeString(Path.of(level, "region", "r.0.0.mca"), line.substring(6));
            else if (line.equals("crash")) System.exit(3);
            else if (line.equals("crash politely")) { log("Encountered an unexpected exception"); break; }
            else if (line.equals("motd")) log(p.getProperty("motd"));
            else if (line.equals("seed")) log("Seed: [" + p.getProperty("level-seed") + "]");
            else if (line.equals("memory")) log("Max " + Runtime.getRuntime().maxMemory() / (1024 * 1024 * 1024) + "G");
            else if (line.startsWith("say ")) log("[Server] " + line.substring(4));
            else if (line.equals("color")) log("\u001B[32mgreen\u001B[0m text");
            else log("Unknown or incomplete command");
        }
    }
}
