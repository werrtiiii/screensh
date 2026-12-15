const fs = require('node:fs/promises');
const path = require('node:path');

async function clearLegacyCache(profile, session, warn = message => console.warn('[Updater cache]', message)) {
  const marker = path.join(profile, '.update-cache-cleared');
  try {
    if (await fs.lstat(marker).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    })) return;
    await session.clearCache();
    await fs.writeFile(marker, '', {flag:'wx'});
  } catch (error) { warn(error.message); }
}

async function pruneFirewallBackups(directory, warn, backup) {
  try {
    require('./update-blocks.cjs').noLinks(directory);
    const names = new Set((await fs.readdir(directory, {withFileTypes:true}))
      .filter(entry => entry.isFile() && /^\d{8}-\d{6}-[a-f0-9]{32}\.(json|wfw)$/.test(entry.name))
      .map(entry => entry.name));
    // The helper writes JSON last. Never trade a complete export for a partial one.
    const pairs = [...names].filter(name => name.endsWith('.wfw') && names.has(name.slice(0,-4)+'.json'));
    if (!pairs.length) return;
    let keep = backup && path.basename(backup);
    if (!keep) {
      const times = await Promise.all(pairs.map(async name => ({
        name, time:(await fs.stat(path.join(directory,name))).mtimeMs,
      })));
      keep = times.sort((a,b) => b.time-a.time)[0].name;
    }
    if (!pairs.includes(keep)) return;
    for (const name of names) {
      if (name === keep || name === keep.slice(0,-4)+'.json') continue;
      try { await fs.unlink(path.join(directory,name)); }
      catch (error) { warn(error.message); }
    }
  } catch (error) { if (error.code !== 'ENOENT') warn(error.message); }
}

module.exports = {clearLegacyCache, pruneFirewallBackups};
