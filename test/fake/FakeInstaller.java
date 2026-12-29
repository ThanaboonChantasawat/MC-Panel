import java.io.*;
import java.nio.file.*;

/** Behaves like the Forge installer: makes the start files, fails for 1.18.2, and never finishes for 1.21.11 */
public class FakeInstaller {
    public static void main(String[] args) throws Exception {
        if (args.length != 1 || !args[0].equals("--installServer")) System.exit(2);
        Path self = Path.of(System.getProperty("java.class.path"));
        boolean neo = self.getFileName().toString().startsWith("neoforge-");
        String id = self.getFileName().toString().replace(neo ? "neoforge-" : "forge-", "").replace("-installer.jar", "");
        System.out.println("Extracting main jar");
        if (id.startsWith("1.18.2")) {
            System.out.println("java.net.UnknownHostException: libraries.minecraft.net");
            System.exit(1);
        }
        // Like the real one, it gives up when one of its downloads breaks, and gets further the next time
        if (id.equals("21.1.95") && !Files.exists(Path.of("libraries/tried"))) {
            Files.createDirectories(Path.of("libraries/tried"));
            System.out.println("These libraries failed to download. Try again.");
            System.out.println("There was an error during installation");
            System.exit(1);
        }
        if (id.startsWith("1.21.11")) {
            try (OutputStream open = new FileOutputStream("installing")) { Thread.sleep(60_000); }
        }
        Files.copy(self, Path.of("forge-shim.jar"), StandardCopyOption.REPLACE_EXISTING);
        Path lib = Path.of((neo ? "libraries/net/neoforged/neoforge/" : "libraries/net/minecraftforge/forge/") + id);
        Files.createDirectories(lib);
        for (String name : new String[] {"win_args.txt", "unix_args.txt"}) Files.writeString(lib.resolve(name), "-cp forge-shim.jar FakeServer");
        Files.writeString(Path.of("user_jvm_args.txt"), "# Memory\n-Xmx3G\n");
        System.out.println("The server installed successfully");
    }
}
