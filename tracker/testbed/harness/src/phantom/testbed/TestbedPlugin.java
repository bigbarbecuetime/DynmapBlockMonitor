package phantom.testbed;

import com.mojang.authlib.GameProfile;
import io.netty.channel.ChannelFutureListener;
import io.netty.channel.embedded.EmbeddedChannel;
import net.minecraft.network.Connection;
import net.minecraft.network.DisconnectionDetails;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.Packet;
import net.minecraft.network.protocol.PacketFlow;
import net.minecraft.network.protocol.game.ServerboundPlayerLoadedPacket;
import net.minecraft.server.MinecraftServer;
import net.minecraft.server.level.ClientInformation;
import net.minecraft.server.level.ServerLevel;
import net.minecraft.server.level.ServerPlayer;
import net.minecraft.server.network.CommonListenerCookie;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.World;
import org.bukkit.block.Block;
import org.bukkit.block.BlockFace;
import org.bukkit.configuration.ConfigurationSection;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.craftbukkit.CraftWorld;
import org.bukkit.entity.Player;
import org.bukkit.event.block.BlockBreakEvent;
import org.bukkit.event.block.BlockPlaceEvent;
import org.bukkit.plugin.java.JavaPlugin;
import org.bukkit.scheduler.BukkitRunnable;

import java.io.IOException;
import java.io.Writer;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.time.ZoneOffset;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.UUID;

/**
 * Ground truth for the tracker: scripted players whose real positions are
 * known to the block, on a real server with the real Dynmap.
 *
 * <p>WHY REAL PLAYERS AND NOT A SIMULATED FEED. The tracker infers position
 * from tiles re-rendering, and what makes a tile re-render is not something
 * that can be faithfully faked from outside: Dynmap renders on block events
 * and on chunk GENERATION, never on a plain chunk load, so the shape of the
 * signal is decided by which chunks a moving player pulls into existence and
 * how the server's render queue drains. A hand-written feed would encode
 * whatever the author already believed about that, and the belief is the thing
 * under test. These are {@link ServerPlayer}s joined through the real login
 * path, so they hold real chunk tickets, generate real terrain, appear in the
 * real Server List Ping sample the tracker reads its roster from, and their
 * renders are produced by the real plugin.</p>
 *
 * <p>Truth is written every second to truth.csv -- time, name, world, x, y, z,
 * activity -- in the same UTC-second format the tracker stamps its own rows
 * with, so the two logs join on time with no correction.</p>
 */
public final class TestbedPlugin extends JavaPlugin implements org.bukkit.event.Listener {

    private static final DateTimeFormatter STAMP =
        DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss'Z'").withZone(ZoneOffset.UTC);

    private final List<Actor> actors = new ArrayList<>();
    private Writer truth;
    private Writer events;
    private Writer environment;
    private Writer chunkEvents;
    private TransferRecorder transferRecorder;
    private Path outDir;
    private long startedTick;
    private int durationTicks;
    private int warmupTicks;
    private boolean finished;
    private boolean preparingRegion;

    @Override
    public void onEnable() {
        Path scenarioPath = Paths.get(getConfigString("scenario",
            getDataFolder().toPath().resolve("scenario.yml").toString()));
        outDir = Paths.get(getConfigString("out", getDataFolder().toPath().resolve("out").toString()));
        try {
            Files.createDirectories(outDir);
            truth = Files.newBufferedWriter(outDir.resolve("truth.csv"), StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
            truth.write("time,player,world,x,y,z,activity\n");
            events = Files.newBufferedWriter(outDir.resolve("truth_events.csv"), StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
            events.write("time,player,event,detail\n");
            environment = Files.newBufferedWriter(outDir.resolve("truth_environment.csv"), StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
            environment.write("time,event,source,x,y,z,before,after\n");
            chunkEvents = Files.newBufferedWriter(outDir.resolve("truth_chunks.csv"), StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.TRUNCATE_EXISTING);
            chunkEvents.write("time,event,world,x,z,new_chunk\n");
        } catch (IOException e) {
            getLogger().severe("cannot open truth logs: " + e);
            setEnabled(false);
            return;
        }

        YamlConfiguration cfg = YamlConfiguration.loadConfiguration(scenarioPath.toFile());
        // QA provenance only. Actual generator seeds are never public tracker inputs.
        try {
            StringBuilder metadata = new StringBuilder("world,seed,environment,min_y,max_y\n");
            for (World world : Bukkit.getWorlds()) {
                metadata.append('"').append(world.getName().replace("\"", "\"\"")).append("\",")
                    .append(world.getSeed()).append(',').append(world.getEnvironment().name()).append(',')
                    .append(world.getMinHeight()).append(',').append(world.getMaxHeight()).append('\n');
            }
            Files.writeString(outDir.resolve("world_metadata.csv"), metadata.toString(), StandardCharsets.UTF_8);
        } catch (IOException e) {
            getLogger().warning("cannot save QA world metadata: " + e);
        }
        if (cfg.getBoolean("passive", false)) {
            try { transferRecorder = new TransferRecorder(this,outDir); }
            catch(IOException e) { throw new IllegalStateException("Cannot open private transfer log",e); }
            Bukkit.getPluginManager().registerEvents(this, this);
            new BukkitRunnable() {
                @Override public void run() {
                    for (Player p : Bukkit.getOnlinePlayers()) {
                        Location l = p.getLocation();
                        writeTruth(p.getName(), l.getWorld().getName(), l.getX(), l.getY(), l.getZ(), "gameplay");
                    }
                }
            }.runTaskTimer(this, 20L, 20L);
            getLogger().info("passive gameplay recorder: no scripted players or movement");
            return;
        }
        durationTicks = cfg.getInt("durationSec", 600) * 20;
        /* Dynmap renders the spawn chunks as the server starts and the queue
           takes a while to drain. Scripted movement inside that window would be
           scored against renders nobody's player caused, so the run waits it
           out rather than explaining it away later. */
        warmupTicks = cfg.getInt("warmupSec", 60) * 20;

        for (String key : cfg.getConfigurationSection("actors").getKeys(false)) {
            ConfigurationSection sec = cfg.getConfigurationSection("actors").getConfigurationSection(key);
            actors.add(Actor.parse(key, sec, this));
        }
        getLogger().info("testbed: " + actors.size() + " actors, "
            + (durationTicks / 20) + "s after a " + (warmupTicks / 20) + "s warmup");

        /* PRE-GENERATE THE GROUND THE SCENARIO WALKS OVER.
           A chunk generates once, ever, and generating one is by far the
           loudest thing a player can do to the map: a player walking into
           virgin terrain at 4.3 blocks/s creates about 22 tiles a second of
           render work against a pipeline that manages two. The queue then runs
           minutes deep and every position the tracker reports is stale by that
           much -- which is a real failure mode, but it is not the one that
           matters here. The server this tracker watches has been up for years
           and its ground already exists; renders there come from block events
           and the occasional new corner.

           So the world is made first, with nobody on it, and the scenario then
           runs over ground that already exists. The renders it produces are the
           ones a settled server produces. */
        int pregen = cfg.getInt("pregenRadius", 0);
        if (pregen > 0) pregenerate(cfg, pregen);

        startedTick = 0;
        new BukkitRunnable() {
            @Override public void run() { tick(); }
        }.runTaskTimer(this, 1L, 1L);
    }

    /**
     * Generates every chunk the scenario will touch, before anybody joins.
     *
     * <p>Synchronous and on the main thread on purpose: this must be FINISHED
     * before the run starts, and a half-generated world would put a burst of
     * chunk generation in the middle of the measurement -- exactly the thing it
     * exists to remove. It runs during the warmup, which is what the warmup is
     * for, and the render queue it fills is drained by the same warmup.</p>
     */
    private void pregenerate(YamlConfiguration cfg, int radiusChunks) {
        long started = System.currentTimeMillis();
        int made = 0;
        /* DYNMAP OFF WHILE THE GROUND IS MADE. Generating 5,000 chunks fires
           chunkgenerate 5,000 times, which is 20,000 tiles of render work --
           hours of it, and the scenario would then run on top of a queue far
           deeper than anything it was meant to measure. Pausing updates means
           the ground exists and the render queue is empty when the players
           arrive, which is the state a long-lived server is actually in. */
        Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "dynmap pause all");
        for (String key : cfg.getConfigurationSection("actors").getKeys(false)) {
            ConfigurationSection sec = cfg.getConfigurationSection("actors").getConfigurationSection(key);
            World world = Bukkit.getWorld(sec.getString("world", "world"));
            if (world == null) continue;
            // Every waypoint the route names, plus the start, each with a
            // radius around it -- the players walk between these, and the view
            // distance reaches out from wherever they are.
            List<int[]> spots = new ArrayList<>();
            spots.add(new int[] { (int) sec.getDouble("startX", 0), (int) sec.getDouble("startZ", 0) });
            for (java.util.Map<?, ?> leg : sec.getMapList("legs")) {
                Object x = leg.get("x"), z = leg.get("z");
                if (x instanceof Number && z instanceof Number) {
                    spots.add(new int[] { ((Number) x).intValue(), ((Number) z).intValue() });
                }
            }
            for (int i = 0; i < spots.size(); i++) {
                int[] a = spots.get(i);
                int[] b = spots.get(Math.min(i + 1, spots.size() - 1));
                // Walk the segment in chunk steps so the corridor between two
                // waypoints is generated, not just the ends of it.
                int steps = Math.max(1, (int) (Math.hypot(b[0] - a[0], b[1] - a[1]) / 16));
                for (int s = 0; s <= steps; s++) {
                    int px = a[0] + (b[0] - a[0]) * s / steps;
                    int pz = a[1] + (b[1] - a[1]) * s / steps;
                    int cx = px >> 4, cz = pz >> 4;
                    for (int dx = -radiusChunks; dx <= radiusChunks; dx++) {
                        for (int dz = -radiusChunks; dz <= radiusChunks; dz++) {
                            if (world.isChunkGenerated(cx + dx, cz + dz)) continue;
                            world.getChunkAt(cx + dx, cz + dz);
                            made++;
                        }
                    }
                }
            }
        }
        /* Pausing stops Dynmap RENDERING, not queueing: every generated chunk
           still put its tiles on the queue, and unpausing rendered them during
           the scenario -- a flood at each newly generated base that kept the
           queue minutes deep and pushed real players' renders minutes late.
           Drop that backlog before anybody joins. */
        Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "dynmap purgequeue");
        // Back on before anybody joins. Everything from here is a render the
        // scenario caused, which is the whole measurement.
        Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "dynmap pause none");
        getLogger().info("testbed: pre-generated " + made + " chunks in "
            + ((System.currentTimeMillis() - started) / 1000) + "s (dynmap paused throughout)");
    }

    private String getConfigString(String key, String fallback) {
        String prop = System.getProperty("phantom.testbed." + key);
        if (prop != null && !prop.isEmpty()) return prop;
        return fallback;
    }

    private void prepareRegion(int x, int z, int radius, org.bukkit.command.CommandSender sender) {
        World world = Bukkit.getWorld("world");
        if (world == null || preparingRegion) { sender.sendMessage("QA PREGEN FAILED: world unavailable or job active"); return; }
        preparingRegion = true;
        Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "dynmap pause all");
        List<int[]> coordinates = new ArrayList<>();
        for (int dx = -radius; dx <= radius; dx++) {
            for (int dz = -radius; dz <= radius; dz++) coordinates.add(new int[] {(x >> 4) + dx, (z >> 4) + dz});
        }
        // Paper1.21.4 World#getChunkAtAsync: completion occurs on the main
        // thread. One outstanding request; never block a tick awaiting it.
        new BukkitRunnable() {
            int completed;
            java.util.concurrent.CompletableFuture<org.bukkit.Chunk> pending;
            private void finish(boolean success, String reason) {
                cancel(); preparingRegion = false;
                Bukkit.dispatchCommand(Bukkit.getConsoleSender(), "dynmap pause none");
                sender.sendMessage(success ? "QA PREGEN COMPLETE centre=" + x + "," + z + " radius=" + radius + " chunks=" + completed
                    : "QA PREGEN FAILED: " + reason);
            }
            @Override public void run() {
                if (!Bukkit.getOnlinePlayers().isEmpty()) { finish(false, "player joined during preparation"); return; }
                if (pending != null) {
                    if (!pending.isDone()) return;
                    try {
                        org.bukkit.Chunk chunk = pending.join();
                        world.unloadChunkRequest(chunk.getX(), chunk.getZ());
                    } catch (RuntimeException e) { finish(false, e.toString()); return; }
                    pending = null; completed++;
                    if (completed % 128 == 0) getLogger().info("QA PREGEN progress " + completed + "/" + coordinates.size());
                }
                if (completed == coordinates.size()) { finish(true, ""); return; }
                int[] coordinate = coordinates.get(completed);
                pending = world.getChunkAtAsync(coordinate[0], coordinate[1], true, false);
            }
        }.runTaskTimer(this, 1L, 1L);
    }

    @Override
    public boolean onCommand(org.bukkit.command.CommandSender sender, org.bukkit.command.Command command, String label, String[] args) {
        if (command.getName().equalsIgnoreCase("qapregen")) {
            // Offline preparation only: never alter the world beneath gameplay.
            if (!(sender instanceof org.bukkit.command.ConsoleCommandSender) || !Bukkit.getOnlinePlayers().isEmpty() || args.length != 3) return false;
            try {
                int x = Integer.parseInt(args[0]), z = Integer.parseInt(args[1]), radius = Integer.parseInt(args[2]);
                if (Math.abs((long)x) > 8000 || Math.abs((long)z) > 8000 || radius < 1 || radius > 24) return false;
                prepareRegion(x, z, radius, sender);
            } catch (NumberFormatException e) { return false; }
            return true;
        }
        if (!command.getName().equalsIgnoreCase("qatp") || args.length != 3) return false;
        Player p = Bukkit.getPlayerExact(args[0]);
        if (p == null) { sender.sendMessage("QA player is not online"); return true; }
        try {
            double x = Double.parseDouble(args[1]), z = Double.parseDouble(args[2]);
            if (!Double.isFinite(x) || !Double.isFinite(z) || Math.abs(x) > 10000 || Math.abs(z) > 10000) return false;
            // Initial placement only. Load the destination before asking its
            // height; vanilla execute positioned-over fails in unloaded chunks.
            p.getWorld().getChunkAt(((int)Math.floor(x)) >> 4, ((int)Math.floor(z)) >> 4);
            p.teleport(Actor.surface(p.getWorld(), x, z));
            note(p.getName(), "setup-spawn", x + " " + z);
        } catch (NumberFormatException e) { return false; }
        return true;
    }

    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR)
    public void joined(org.bukkit.event.player.PlayerJoinEvent e) { note(e.getPlayer().getName(), "join", e.getPlayer().getUniqueId().toString()); }

    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR)
    public void left(org.bukkit.event.player.PlayerQuitEvent e) { note(e.getPlayer().getName(), "leave", e.getPlayer().getUniqueId().toString()); }

    // Server-only QA evidence: generation and loading are different signals.
    // Dynmap can render newly generated terrain; a plain load need not change
    // an image. These rows never enter the public tracker or model features.
    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR)
    public void chunkLoaded(org.bukkit.event.world.ChunkLoadEvent e) {
        chunkEvent("load", e.getChunk(), Boolean.toString(e.isNewChunk()));
    }

    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR, ignoreCancelled = true)
    public void chunkUnloaded(org.bukkit.event.world.ChunkUnloadEvent e) {
        chunkEvent("unload", e.getChunk(), "");
    }

    private void chunkEvent(String event, org.bukkit.Chunk chunk, String generated) {
        if (chunkEvents == null) return;
        try {
            chunkEvents.write(Instant.now().toString() + "," + event + "," + chunk.getWorld().getName()
                + "," + chunk.getX() + "," + chunk.getZ() + "," + generated + "\n");
            chunkEvents.flush();
        } catch (IOException ignored) { }
    }

    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR, ignoreCancelled = true)
    public void mined(BlockBreakEvent e) {
        Block b = e.getBlock();
        note(e.getPlayer().getName(), "mine", b.getX() + " " + b.getY() + " " + b.getZ());
    }

    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR, ignoreCancelled = true)
    public void built(BlockPlaceEvent e) {
        Block b = e.getBlockPlaced();
        note(e.getPlayer().getName(), "build", b.getX() + " " + b.getY() + " " + b.getZ());
    }

    // Ground-truth labels only. Never cancel events, mutate blocks or pass this
    // server-only cause information to the public-feed tracker.
    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR, ignoreCancelled = true)
    public void entityChanged(org.bukkit.event.entity.EntityChangeBlockEvent e) {
        environment("entity-change", e.getEntityType().name(), e.getBlock(), e.getTo());
    }

    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR, ignoreCancelled = true)
    public void faded(org.bukkit.event.block.BlockFadeEvent e) {
        environment("fade", "environment", e.getBlock(), e.getNewState().getType());
    }

    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR, ignoreCancelled = true)
    public void spread(org.bukkit.event.block.BlockSpreadEvent e) {
        environment("spread", e.getSource().getType().name(), e.getBlock(), e.getNewState().getType());
    }

    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR, ignoreCancelled = true)
    public void formed(org.bukkit.event.block.BlockFormEvent e) {
        if (!(e instanceof org.bukkit.event.block.BlockSpreadEvent))
            environment("form", "environment", e.getBlock(), e.getNewState().getType());
    }

    @org.bukkit.event.EventHandler(priority = org.bukkit.event.EventPriority.MONITOR, ignoreCancelled = true)
    public void grown(org.bukkit.event.block.BlockGrowEvent e) {
        if (!(e instanceof org.bukkit.event.block.BlockFormEvent))
            environment("grow", "environment", e.getBlock(), e.getNewState().getType());
    }

    private void environment(String event, String source, Block block, Material after) {
        if (environment == null || block.getType() == after) return;
        try {
            environment.write(Instant.now().toString() + "," + event + "," + source + ","
                + block.getX() + "," + block.getY() + "," + block.getZ() + ","
                + block.getType().name() + "," + after.name() + "\n");
            environment.flush();
        } catch (IOException ignored) { }
    }

    @Override
    public void onDisable() {
        close();
    }

    private void tick() {
        startedTick++;
        if (startedTick <= warmupTicks) {
            if (startedTick == warmupTicks) {
                getLogger().info("testbed: warmup over, scenario starts");
                note("*", "scenario-start", "");
            }
            return;
        }
        long t = startedTick - warmupTicks;
        if (finished) return;
        if (t > durationTicks) {
            finish();
            return;
        }
        for (Actor a : actors) a.advance(t);
        // One row per player per second. Denser than the tracker can ever
        // resolve (its slices are a minute), which is the point: the scorer
        // interpolates truth to whatever instant an estimate lands on.
        if (t % 20 == 0) {
            for (Actor a : actors) a.recordTruth();
        }
    }

    private void finish() {
        finished = true;
        note("*", "scenario-end", "");
        for (Actor a : actors) a.leave("scenario end");
        close();
        getLogger().info("TESTBED DONE");
        try {
            Files.writeString(outDir.resolve("done.marker"), "done\n", StandardCharsets.UTF_8);
        } catch (IOException ignored) { }
    }

    private void close() {
        try { if(transferRecorder!=null) { transferRecorder.close(); transferRecorder=null; } }
        catch(IOException error) { getLogger().severe("Cannot close QA transfer log: "+error); }
        try { if (truth != null) { truth.flush(); truth.close(); truth = null; } } catch (IOException ignored) { }
        try { if (events != null) { events.flush(); events.close(); events = null; } } catch (IOException ignored) { }
        try { if (environment != null) { environment.flush(); environment.close(); environment = null; } } catch (IOException ignored) { }
        try { if (chunkEvents != null) { chunkEvents.flush(); chunkEvents.close(); chunkEvents = null; } } catch (IOException ignored) { }
    }

    void writeTruth(String player, String world, double x, double y, double z, String activity) {
        if (truth == null) return;
        try {
            truth.write(STAMP.format(Instant.now()) + "," + player + "," + world + ","
                + fmt(x) + "," + fmt(y) + "," + fmt(z) + "," + activity + "\n");
            truth.flush();
        } catch (IOException ignored) { }
    }

    void note(String player, String event, String detail) {
        if (events == null) return;
        try {
            events.write(STAMP.format(Instant.now()) + "," + player + "," + event + ","
                + detail.replace(',', ';') + "\n");
            events.flush();
        } catch (IOException ignored) { }
    }

    private static String fmt(double v) {
        return String.format(Locale.ROOT, "%.2f", v);
    }

    // ───────────────────────────────────────────────────────────── actors ──

    /** One scripted player: when they are on, where they go, and what they do. */
    static final class Actor {
        private final String name;
        private final long joinTick;
        private final long leaveTick;
        private final List<Leg> legs;
        private final TestbedPlugin plugin;
        private final String worldName;
        private final double startX;
        private final double startZ;
        /* "allow server listings" off, which makes the server answer a status
           ping with "Anonymous Player" instead of the name. A real quirk of the
           production server, reproducible here on demand instead of waited for. */
        private final boolean anonymous;

        private ServerPlayer handle;
        private Player bukkit;
        private int legIndex;
        private long legStartTick = -1;
        private String activity = "offline";

        private Actor(String name, long joinTick, long leaveTick, String worldName,
                      double startX, double startZ, boolean anonymous,
                      List<Leg> legs, TestbedPlugin plugin) {
            this.name = name;
            this.joinTick = joinTick;
            this.leaveTick = leaveTick;
            this.worldName = worldName;
            this.startX = startX;
            this.startZ = startZ;
            this.anonymous = anonymous;
            this.legs = legs;
            this.plugin = plugin;
        }

        static Actor parse(String name, ConfigurationSection sec, TestbedPlugin plugin) {
            List<Leg> legs = new ArrayList<>();
            for (java.util.Map<?, ?> raw : sec.getMapList("legs")) {
                java.util.Map<String, Object> leg = new java.util.LinkedHashMap<>();
                raw.forEach((k, v) -> leg.put(String.valueOf(k), v));
                legs.add(Leg.parse(leg));
            }
            return new Actor(
                sec.getString("name", name),
                (long) (sec.getDouble("joinSec", 0) * 20),
                (long) (sec.getDouble("leaveSec", Double.MAX_VALUE / 40) * 20),
                sec.getString("world", "world"),
                sec.getDouble("startX", 0), sec.getDouble("startZ", 0),
                sec.getBoolean("anonymous", false),
                legs, plugin);
        }

        void advance(long t) {
            if (handle == null) {
                if (t < joinTick || t > leaveTick) return;
                join();
                return;
            }
            if (t > leaveTick) { leave("scripted leave"); return; }
            if (legIndex >= legs.size()) { activity = "idle"; return; }
            if (legStartTick < 0) legStartTick = t;
            Leg leg = legs.get(legIndex);
            boolean done = leg.step(this, t - legStartTick);
            activity = leg.activity();
            if (done) { legIndex++; legStartTick = -1; }
        }

        private void join() {
            World world = Bukkit.getWorld(worldName);
            if (world == null) { plugin.getLogger().warning("no world " + worldName); return; }
            Location at = surface(world, startX, startZ);
            handle = FakePlayers.spawn(name, at, anonymous);
            bukkit = handle.getBukkitEntity();
            plugin.note(name, "join", worldName + " " + fmt(at.getX()) + " " + fmt(at.getZ()));
            activity = "joined";
        }

        void leave(String why) {
            if (handle == null) return;
            plugin.note(name, "leave", why);
            FakePlayers.remove(handle);
            handle = null;
            bukkit = null;
            activity = "offline";
        }

        void recordTruth() {
            if (bukkit == null) return;
            Location l = bukkit.getLocation();
            plugin.writeTruth(name, l.getWorld().getName(), l.getX(), l.getY(), l.getZ(), activity);
        }

        Player player() { return bukkit; }
        String name() { return name; }
        TestbedPlugin plugin() { return plugin; }

        /** The ground at x/z, so a scripted walk follows terrain instead of flying. */
        static Location surface(World world, double x, double z) {
            int y = world.getHighestBlockYAt((int) Math.floor(x), (int) Math.floor(z));
            return new Location(world, x, y + 1, z);
        }
    }

    // ─────────────────────────────────────────────────────────────── legs ──

    /** One instruction in a route. Returns true when it is finished. */
    abstract static class Leg {
        abstract boolean step(Actor actor, long legTick);
        abstract String activity();

        static Leg parse(java.util.Map<String, Object> raw) {
            String type = String.valueOf(raw.get("type"));
            switch (type) {
                case "walk":
                case "sprint":
                case "run": {
                    double speed = num(raw.get("speed"), type.equals("walk") ? 4.3 : 5.6);
                    return new Move(num(raw.get("x"), 0), num(raw.get("z"), 0), speed, type);
                }
                case "stand":
                    return new Stand((long) (num(raw.get("sec"), 30) * 20));
                case "mine":
                    return new Work((long) (num(raw.get("sec"), 30) * 20),
                        (long) (num(raw.get("period"), 3) * 20), true);
                case "build":
                    return new Work((long) (num(raw.get("sec"), 30) * 20),
                        (long) (num(raw.get("period"), 3) * 20), false);
                case "teleport":
                    return new Jump(num(raw.get("x"), 0), num(raw.get("z"), 0),
                        String.valueOf(raw.getOrDefault("world", "world")), "teleport");
                case "nether":
                    return new Jump(num(raw.get("x"), 0), num(raw.get("z"), 0),
                        String.valueOf(raw.getOrDefault("world", "world_nether")), "nether");
                default:
                    throw new IllegalArgumentException("unknown leg type " + type);
            }
        }

        static double num(Object o, double fallback) {
            if (o instanceof Number n) return n.doubleValue();
            if (o == null) return fallback;
            return Double.parseDouble(String.valueOf(o));
        }
    }

    /** Walking or sprinting to a point at a real game speed. */
    static final class Move extends Leg {
        private final double toX, toZ, blocksPerSecond;
        private final String kind;

        Move(double toX, double toZ, double blocksPerSecond, String kind) {
            this.toX = toX; this.toZ = toZ; this.blocksPerSecond = blocksPerSecond; this.kind = kind;
        }

        @Override boolean step(Actor actor, long legTick) {
            Player p = actor.player();
            if (p == null) return true;
            Location at = p.getLocation();
            double dx = toX - at.getX(), dz = toZ - at.getZ();
            double dist = Math.hypot(dx, dz);
            double stepLen = blocksPerSecond / 20.0;
            if (dist <= stepLen) {
                p.teleport(Actor.surface(at.getWorld(), toX, toZ));
                return true;
            }
            double nx = at.getX() + dx / dist * stepLen;
            double nz = at.getZ() + dz / dist * stepLen;
            Location next = Actor.surface(at.getWorld(), nx, nz);
            next.setDirection(new org.bukkit.util.Vector(dx, 0, dz));
            p.teleport(next);
            return false;
        }

        @Override String activity() { return kind; }
    }

    /** Standing still -- the case the tracker cannot see at all. */
    static final class Stand extends Leg {
        private final long ticks;
        Stand(long ticks) { this.ticks = ticks; }
        @Override boolean step(Actor actor, long legTick) { return legTick >= ticks; }
        @Override String activity() { return "standing"; }
    }

    /**
     * Mining or building in place. The block events are fired for real rather
     * than the block being set quietly: Dynmap's render triggers listen to
     * BlockBreakEvent and BlockPlaceEvent, and a plugin that changes a block
     * without them produces no render at all -- which would make the testbed
     * quietly stop testing the case it is named after.
     */
    static final class Work extends Leg {
        private final long ticks, period;
        private final boolean mining;
        private int n;

        Work(long ticks, long period, boolean mining) {
            this.ticks = ticks; this.period = Math.max(1, period); this.mining = mining;
        }

        @Override boolean step(Actor actor, long legTick) {
            Player p = actor.player();
            if (p == null) return true;
            if (legTick % period == 0) {
                Location at = p.getLocation();
                int dx = (n % 5) - 2, dz = ((n / 5) % 5) - 2;
                n++;
                Block target = at.getWorld().getBlockAt(
                    at.getBlockX() + dx, at.getBlockY() - 1, at.getBlockZ() + dz);
                if (mining) {
                    if (target.getType() == Material.AIR) return legTick >= ticks;
                    BlockBreakEvent ev = new BlockBreakEvent(target, p);
                    Bukkit.getPluginManager().callEvent(ev);
                    if (!ev.isCancelled()) target.setType(Material.AIR, true);
                    actor.plugin().note(actor.name(), "mine",
                        target.getX() + " " + target.getY() + " " + target.getZ());
                } else {
                    Block above = target.getRelative(BlockFace.UP);
                    if (above.getType() != Material.AIR) return legTick >= ticks;
                    org.bukkit.block.BlockState was = above.getState();
                    above.setType(Material.COBBLESTONE, true);
                    BlockPlaceEvent ev = new BlockPlaceEvent(above, was, target, p.getInventory().getItemInMainHand(),
                        p, true, org.bukkit.inventory.EquipmentSlot.HAND);
                    Bukkit.getPluginManager().callEvent(ev);
                    actor.plugin().note(actor.name(), "build",
                        above.getX() + " " + above.getY() + " " + above.getZ());
                }
            }
            return legTick >= ticks;
        }

        @Override String activity() { return mining ? "mining" : "building"; }
    }

    /** An instant jump: a pearl, a command, or stepping through a portal. */
    static final class Jump extends Leg {
        private final double x, z;
        private final String world;
        private final String kind;

        Jump(double x, double z, String world, String kind) {
            this.x = x; this.z = z; this.world = world; this.kind = kind;
        }

        @Override boolean step(Actor actor, long legTick) {
            Player p = actor.player();
            if (p == null) return true;
            World w = Bukkit.getWorld(world);
            if (w == null) return true;
            p.teleport(Actor.surface(w, x, z));
            actor.plugin().note(actor.name(), kind, world + " " + (int) x + " " + (int) z);
            return true;
        }

        @Override String activity() { return kind; }
    }

    // ────────────────────────────────────────────────────────── fake player ──

    /**
     * A player the server cannot tell from a real one, joined through
     * PlayerList.placeNewPlayer over an in-memory channel. The connection
     * reports itself connected forever and drops every clientbound packet
     * before serialization -- a real Connection eventually fails to encode one
     * against a channel nobody reads, and vanilla answers that by closing the
     * channel, which makes the player immobile.
     */
    static final class FakePlayers {
        static ServerPlayer spawn(String name, Location location, boolean anonymous) {
            MinecraftServer server = MinecraftServer.getServer();
            ServerLevel level = ((CraftWorld) location.getWorld()).getHandle();
            UUID uuid = UUID.nameUUIDFromBytes(("PhantomTestbed:" + name).getBytes(StandardCharsets.UTF_8));
            GameProfile profile = new GameProfile(uuid, name);

            /* allowsListing = true, which createDefault() does NOT give you.
               That flag is the client's "allow server listings" option, and
               with it off the server replaces the name in its status sample
               with "Anonymous Player" -- the exact string the production log
               carries and the model has a whole rule for. Getting it by
               accident would mean every scored run silently tested the
               unnamed-player path instead of the roster, so it is set on
               purpose here and flipped on purpose in the scenario that means
               to test it. */
            ClientInformation info = new ClientInformation(
                "en_us", 10, net.minecraft.world.entity.player.ChatVisiblity.FULL, true,
                0x7F, net.minecraft.world.entity.HumanoidArm.RIGHT, false,
                anonymous ? false : true, net.minecraft.server.level.ParticleStatus.ALL);
            ServerPlayer player = new ServerPlayer(server, level, profile, info);
            EmbeddedChannel channel = new EmbeddedChannel();
            Connection.configureInMemoryPipeline(channel.pipeline(), PacketFlow.SERVERBOUND);
            FakeConnection connection = new FakeConnection();
            channel.pipeline().addLast("packet_handler", connection);
            connection.channel = channel;
            connection.address = new InetSocketAddress(InetAddress.getLoopbackAddress(), 0);

            server.getPlayerList().placeNewPlayer(connection, player,
                CommonListenerCookie.createInitial(profile, false));
            player.connection.handleAcceptPlayerLoad(new ServerboundPlayerLoadedPacket());
            player.getBukkitEntity().teleport(location);
            return player;
        }

        static void remove(ServerPlayer player) {
            MinecraftServer.getServer().getPlayerList().remove(player);
        }

        private static final class FakeConnection extends Connection {
            FakeConnection() { super(PacketFlow.SERVERBOUND); }
            @Override public boolean isConnected() { return true; }
            @Override public void send(Packet<?> packet) { }
            // 1.21.4 sends with a PacketSendListener, 26.x with a netty
            // ChannelFutureListener. No @Override, so one source compiles
            // against both servers and each overrides its own pair.
            public void send(Packet<?> packet, net.minecraft.network.PacketSendListener listener) { }
            public void send(Packet<?> packet, net.minecraft.network.PacketSendListener listener, boolean flush) { }
            public void send(Packet<?> packet, ChannelFutureListener listener) { }
            public void send(Packet<?> packet, ChannelFutureListener listener, boolean flush) { }
            @Override public void flushChannel() { }
            @Override public void disconnect(Component reason) { }
            @Override public void disconnect(DisconnectionDetails details) { }
            @Override public void handleDisconnection() { }
        }
    }
}
