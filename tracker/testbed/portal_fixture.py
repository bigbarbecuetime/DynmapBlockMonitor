"""Local-only physical portal fixtures; never tracker inputs."""
def commands():
    out=['difficulty peaceful','gamerule doMobSpawning false','gamerule spawn_mobs false']
    def cmd(world,text):out.append("execute in minecraft:"+world+" run "+text)
    pads=[(1000,1000),(1800,1000),(-1000,1000),(-1800,1000),(-500,1500)]
    for x,z in pads:
        cmd('overworld',f'forceload add {x-10} {z-10} {x+10} {z+10}')
        cmd('overworld',f'fill {x-10} 63 {z-10} {x+10} 63 {z+10} stone')
        cmd('overworld',f'fill {x-10} 64 {z-10} {x+10} 70 {z+10} air')
    cmd('the_nether','forceload add 115 115 236 135')
    # Seal all six faces: an open ceiling lets natural lava flow back in.
    cmd('the_nether','fill 115 63 115 236 71 135 stone')
    cmd('the_nether','fill 116 64 116 235 70 134 air')
    for world,x,z in [('overworld',1000,1000),('overworld',1800,1000),('the_nether',125,125),('the_nether',225,125)]:
        cmd(world,f'fill {x-1} 63 {z} {x+2} 67 {z} obsidian')
        cmd(world,f'fill {x} 64 {z} {x+1} 66 {z} nether_portal[axis=x]')
    cmd('overworld','forceload remove all')
    cmd('the_nether','forceload remove all')
    return out
