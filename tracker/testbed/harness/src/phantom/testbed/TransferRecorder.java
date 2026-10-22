package phantom.testbed;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.time.Instant;
import java.util.*;
import org.bukkit.Location;
import org.bukkit.entity.Player;
import org.bukkit.event.*;
import org.bukkit.event.player.*;
import org.bukkit.plugin.java.JavaPlugin;

/** Private QA labels only. See docs/research/2026-10-19-physical-portals.md.
 * Portal getTo can be a search origin, so only settled actual positions confirm arrival.
 */
final class TransferRecorder implements Listener, AutoCloseable {
    private final JavaPlugin plugin;
    private final Writer writer;
    private long nextId;
    private final Map<UUID, Pending> pending = new HashMap<>();
    private record Pending(long id, String player, String cause, Location from, Location expected, boolean portal) {}
    TransferRecorder(JavaPlugin plugin, Path directory) throws IOException {
        this.plugin=plugin;
        writer=Files.newBufferedWriter(directory.resolve("truth_transfers.csv"),StandardCharsets.UTF_8,
            StandardOpenOption.CREATE_NEW);
        writer.write("time,id,phase,player,cause,from_world,from_x,from_y,from_z,to_world,to_x,to_y,to_z,confirmed\n");
        writer.flush();
        plugin.getServer().getPluginManager().registerEvents(this,plugin);
    }
    @EventHandler(priority=EventPriority.MONITOR,ignoreCancelled=true)
    public void portal(PlayerPortalEvent e) { attempt(e,true); }
    @EventHandler(priority=EventPriority.MONITOR,ignoreCancelled=true)
    public void teleport(PlayerTeleportEvent e) {
        if (!(e instanceof PlayerPortalEvent)) attempt(e,false);
    }
    private void attempt(PlayerTeleportEvent e, boolean portal) {
        if(e.getTo()==null)return;
        Player player=e.getPlayer();
        Pending p=new Pending(++nextId,player.getName(),e.getCause().name(),e.getFrom().clone(),e.getTo().clone(),portal);
        pending.put(player.getUniqueId(),p);
        write(p,portal?"portal-attempt":"teleport-attempt",p.expected(),false);
        plugin.getServer().getScheduler().runTask(plugin,()->{
            if(pending.get(player.getUniqueId())!=p)return;
            pending.remove(player.getUniqueId());
            Location actual=player.getLocation();
            // Portal search can choose a different location. The confirmed world
            // transition, not the provisional search origin, establishes arrival.
            boolean worldChange=!p.from().getWorld().equals(actual.getWorld());
            boolean destination=actual.getWorld().equals(p.expected().getWorld());
            boolean near=destination && actual.distanceSquared(p.expected())<=16;
            boolean arrived=player.isOnline() && destination && (p.portal()?worldChange:near);
            write(p,arrived?"settled":"not-arrived",actual,arrived);
        });
    }
    @EventHandler(priority=EventPriority.MONITOR)
    public void changedWorld(PlayerChangedWorldEvent e) {
        Pending p=pending.get(e.getPlayer().getUniqueId());
        if(p!=null)write(p,"world-changed",e.getPlayer().getLocation(),false);
    }
    private static String quoted(String s) {return "\""+s.replace("\"","\"\"")+"\"";}
    private static String at(Location l) {
        return quoted(l.getWorld().getName())+","+l.getX()+","+l.getY()+","+l.getZ();
    }
    private void write(Pending p,String phase,Location to,boolean confirmed) {
        try {
            writer.write(Instant.now()+","+p.id()+","+phase+","+quoted(p.player())+","+p.cause()+","
                +at(p.from())+","+at(to)+","+confirmed+"\n");
            writer.flush();
        } catch(IOException error) {throw new IllegalStateException("QA transfer log failed",error);}
    }
    @Override public void close() throws IOException {writer.flush();writer.close();}
}
