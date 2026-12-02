/**
 * True USB Write Progress — GNOME Shell Extension
 * UUID : true-usb-progress@ktauchathuranga.github.io
 *
 * Monitors kernel dirty-cache writes destined for removable USB block
 * devices and shows a real-time top-bar indicator until the flush is done.
 *
 * Architecture:
 *  • UDisks2 D-Bus → discover which block devices are removable + mounted
 *  • /sys/block/<dev>/stat → per-device write sectors & I/O request counts
 *  • Delta tracking + threshold heuristics → ignore metadata writes,
 *    only trigger on real file copy/move operations
 *  • GLib.timeout_add_seconds → 2-second polling loop
 *  • PanelMenu.Button → hidden when idle, visible when writing
 *
 * GNOME 45–51 (ESM – no legacy imports.gi)
 */

import GLib     from 'gi://GLib';
import Gio      from 'gi://Gio';
import GObject  from 'gi://GObject';
import St       from 'gi://St';
import Clutter  from 'gi://Clutter';

import { Extension }   from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main       from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu  from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu  from 'resource:///org/gnome/shell/ui/popupMenu.js';

// ─── Constants ────────────────────────────────────────────────────────────────

const POLL_INTERVAL_SECONDS = 2;
const NOTIFY_COOLDOWN_MS    = 10_000; // min gap between "safe to eject" toasts

// ── Write-detection thresholds ───────────────────────────────────────────────
//
// Two-phase detection strategy:
//
//   Phase 1 — TRIGGER:  Strict thresholds to START a write burst.
//     Only large, sustained I/O can trigger the indicator.  This filters out
//     small metadata writes (journal commits, inode updates, dir entries).
//
//   Phase 2 — SUSTAIN:  Once triggered, ANY device write activity (even small)
//     keeps the indicator alive.  This prevents the indicator from flickering
//     off between kernel writeback bursts during an active copy.
//
//   DONE:  Only when the device is truly idle (zero sector change AND zero
//     in-flight I/O) for a sustained period do we declare the copy finished.

// Phase 1 thresholds (must pass BOTH to trigger)
const MIN_WRITE_RATE_BYTES  = 64 * 1024;  // 64 KB per tick (~32 KB/s @2s poll)
const MIN_AVG_IO_SIZE_BYTES = 16 * 1024;  // 16 KB avg request size

// How many consecutive "truly idle" ticks (no sector change, no in-flight)
// before declaring the write finished.  Linux writeback is bursty, so we need
// a generous window to avoid premature "done" between flush rounds.
// 5 ticks × 2 seconds = 10 second grace period.
const IDLE_TICKS_BEFORE_DONE = 5;

// UDisks2 well-known names
const UDISKS2_BUS_NAME  = 'org.freedesktop.UDisks2';
const UDISKS2_OBJ_PATH  = '/org/freedesktop/UDisks2';
const DBUS_OBJMAN_IFACE = 'org.freedesktop.DBus.ObjectManager';
const UDISKS2_BLOCK     = 'org.freedesktop.UDisks2.Block';
const UDISKS2_DRIVE     = 'org.freedesktop.UDisks2.Drive';
const UDISKS2_FS        = 'org.freedesktop.UDisks2.Filesystem';

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Promisify Gio.File.load_contents_async for async/await usage
Gio._promisify(Gio.File.prototype, 'load_contents_async');

/**
 * Read a text file asynchronously via Gio.
 * Returns null on any error so callers can handle gracefully.
 * @param {string} path
 * @returns {Promise<string|null>}
 */
async function readFileAsync(path) {
    try {
        const file = Gio.File.new_for_path(path);
        const [contents] = await file.load_contents_async(null);
        return new TextDecoder().decode(contents);
    } catch (_) {
        return null;
    }
}

/**
 * Strip the partition suffix from a device name to get the parent disk.
 * UDisks2 reports partition names (e.g. "sda1") but /sys/block/ only
 * contains whole-disk entries (e.g. "sda").
 *
 * Handles:
 *   "sda1"       → "sda"
 *   "nvme0n1p1"  → "nvme0n1"
 *   "sda"        → "sda"   (already a whole disk)
 *
 * @param {string} devName
 * @returns {string}
 */
function toParentDisk(devName) {
    // NVMe: nvme0n1p1 → nvme0n1  (strip the trailing pN)
    const nvmeMatch = devName.match(/^(nvme\d+n\d+)p\d+$/);
    if (nvmeMatch) return nvmeMatch[1];

    // SCSI / USB: sda1 → sda, sdb2 → sdb  (strip trailing digits)
    const sdMatch = devName.match(/^(sd[a-z]+)\d+$/);
    if (sdMatch) return sdMatch[1];

    // mmcblk: mmcblk0p1 → mmcblk0
    const mmcMatch = devName.match(/^(mmcblk\d+)p\d+$/);
    if (mmcMatch) return mmcMatch[1];

    return devName; // already a whole-disk name
}

/**
 * Parse /sys/block/<dev>/stat and return write-related counters.
 * Stat fields (0-indexed): https://www.kernel.org/doc/Documentation/block/stat.txt
 *   4 — writes completed
 *   5 — writes merged
 *   6 — sectors written  (each sector = 512 bytes)
 *   8 — I/Os currently in progress
 *
 * Automatically resolves partition names (e.g. "sda1") to the parent disk
 * ("sda") since /sys/block/ only has whole-disk entries.
 *
 * @param {string} devName  e.g. "sdb1" or "sdb"
 * @returns {Promise<{ writesCompleted: number, sectorsWritten: number, inFlight: number }>}
 */
async function getBlockWriteStats(devName) {
    const disk = toParentDisk(devName);
    const text = await readFileAsync(`/sys/block/${disk}/stat`);
    if (!text) return { writesCompleted: 0, sectorsWritten: 0, inFlight: 0 };
    const f = text.trim().split(/\s+/);
    return {
        writesCompleted : parseInt(f[4], 10) || 0,
        sectorsWritten  : parseInt(f[6], 10) || 0,
        inFlight        : parseInt(f[8], 10) || 0,
    };
}

/**
 * Strip the '/dev/' prefix from a device path string coming from UDisks2
 * (which encodes them as byte arrays in GLib variants).
 * @param {GLib.Variant} byteArrayVariant
 * @returns {string}  e.g. "sdb"
 */
function devicePathToName(byteArrayVariant) {
    try {
        // UDisks2 Device property is 'ay' (byte array).
        // deep_unpack() returns a Uint8Array — decode it directly.
        const bytes = byteArrayVariant.deep_unpack(); // Uint8Array
        // Strip trailing null terminator then decode as UTF-8
        let end = bytes.length;
        while (end > 0 && bytes[end - 1] === 0) end--;
        const str = new TextDecoder().decode(bytes.subarray(0, end));
        return str.replace('/dev/', '');
    } catch (_) {
        return '';
    }
}

// ─── Main Extension Class ─────────────────────────────────────────────────────

export default class TrueUsbProgressExtension extends Extension {

    // ── Lifecycle ──────────────────────────────────────────────────────────

    enable() {
        this._removableDevices = new Map();   // Map<devName, { label }>
        this._lastNotifyTime   = 0;
        this._pollSourceId     = null;
        this._udisksSignalIds  = [];
        this._dbusConnection   = null;

        // Per-device I/O state + write-detection state machine
        // Map<devName, {
        //   prevWrites, prevSectors,      — cumulative counters from last tick
        //   totalBytesThisBurst,          — bytes written in current burst
        //   deltaBytesThisTick,           — bytes written this tick (for speed)
        //   wasWriting,                   — is this device in an active burst?
        //   idleTicks,                    — consecutive idle ticks
        // }>
        this._devStats         = new Map();

        this._buildIndicator();
        this._connectUDisks2();
        this._startPolling();
    }

    disable() {
        this._stopPolling();
        this._disconnectUDisks2();
        this._destroyIndicator();

        this._removableDevices = null;
        this._devStats         = null;
    }

    // ── Indicator (PanelMenu.Button) ───────────────────────────────────────

    _buildIndicator() {
        this._deviceRows = new Map();
        this._indicator = new PanelMenu.Button(0.0, this.metadata.name);

        // BoxLayout defaults to horizontal across supported Shell versions.
        // Avoid the legacy `vertical` property, removed in GNOME Shell 51.
        const box = new St.BoxLayout({
            style_class : 'panel-status-menu-box',
        });

        // Drive / USB icon
        this._icon = new St.Icon({
            icon_name   : 'drive-removable-media-usb-symbolic',
            style_class : 'system-status-icon',
        });

        // Progress text label
        this._label = new St.Label({
            text        : '',
            y_align     : Clutter.ActorAlign.CENTER,
            style_class : 'true-usb-progress-panel-label',
        });

        box.add_child(this._icon);
        box.add_child(this._label);
        box.add_child(new St.Icon({
            icon_name: 'pan-down-symbolic',
            style_class: 'popup-menu-arrow',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._indicator.add_child(box);

        const title = new PopupMenu.PopupMenuItem('USB write activity', {
            reactive: false,
            can_focus: false,
            style_class: 'true-usb-progress-row',
        });
        title.label.add_style_class_name('true-usb-progress-title');
        this._indicator.menu.addMenuItem(title);
        this._indicator.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
        this._indicator.menu.connectObject(
            'open-state-changed', () => this._syncActivityAnimations(), this);

        this._animationSettings = St.Settings.get();
        this._animationSettings.connectObject(
            'notify::enable-animations', () => this._syncActivityAnimations(), this);
        // Reduced motion is a separate preference starting in GNOME Shell 51.
        if ('reduced_motion' in this._animationSettings) {
            this._animationSettings.connectObject(
                'notify::reduced-motion', () => this._syncActivityAnimations(), this);
        }

        // Start hidden; shown only when USB writes are active
        this._indicator.hide();

        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
    }

    _destroyIndicator() {
        this._animationSettings.disconnectObject(this);
        this._animationSettings = null;
        this._indicator.menu.disconnectObject(this);
        for (const dev of this._deviceRows.keys())
            this._removeDeviceRow(dev);

        this._icon.destroy();
        this._icon = null;
        this._label.destroy();
        this._label = null;
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
    }

    _createDeviceRow(dev) {
        const item = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'true-usb-progress-row',
        });
        // Clutter's layout orientation works on every supported Shell version.
        const layout = new Clutter.BoxLayout({orientation: Clutter.Orientation.VERTICAL});
        const content = new St.Widget({
            layout_manager: layout,
            style_class: 'true-usb-progress-device',
            x_expand: true,
        });
        layout.hookup_style(content);
        const name = new St.Label({style_class: 'true-usb-progress-device-name'});
        const details = new St.Label({style_class: 'true-usb-progress-details'});
        const status = new St.Label({style_class: 'true-usb-progress-details', opacity: 190});
        const track = new St.Widget({
            style_class: 'true-usb-progress-track',
            x_expand: true,
            clip_to_allocation: true,
        });
        const pulse = new St.Widget({style_class: 'true-usb-progress-pulse'});
        track.add_child(pulse);
        content.add_child(name);
        content.add_child(details);
        content.add_child(track);
        content.add_child(status);
        item.add_child(content);
        item.label_actor = name;

        const row = {item, name, details, status, track, pulse};
        this._deviceRows.set(dev, row);
        const syncBar = () => {
            if (this._deviceRows.has(dev))
                this._syncActivityBar(row);
        };
        track.connectObject(
            'notify::allocation', syncBar,
            'notify::mapped', syncBar,
            item);
        this._indicator.menu.addMenuItem(item);
        return row;
    }

    _removeDeviceRow(dev) {
        const row = this._deviceRows.get(dev);
        this._deviceRows.delete(dev);
        row.track.disconnectObject(row.item);
        row.pulse.remove_transition('usb-activity');
        row.item.destroy();
    }

    _syncActivityAnimations() {
        for (const row of this._deviceRows.values())
            this._syncActivityBar(row);
    }

    _syncActivityBar(row) {
        // Resolving an allocation can emit another allocation notification.
        if (row.syncing) return;
        row.syncing = true;
        try {
            this._updateActivityBar(row);
        } finally {
            row.syncing = false;
        }
    }

    _updateActivityBar({track, pulse}) {
        pulse.remove_transition('usb-activity');
        if (!track.mapped || !this._indicator.menu.isOpen)
            return;

        // Preferred sizes can collapse to the pulse's size between layouts.
        // Measure the allocated track so reopening cannot shrink the pulse.
        const allocation = track.get_allocation_box();
        const width = allocation.get_width();
        const height = allocation.get_height();
        if (width <= 0 || height <= 0)
            return;

        const pulseWidth = Math.max(1, Math.round(width * 0.28));
        const travel = width - pulseWidth;
        pulse.set_size(pulseWidth, height);
        pulse.translation_x = travel / 2;

        const reducedMotion = 'reduced_motion' in this._animationSettings &&
            this._animationSettings.reduced_motion === St.ReducedMotion.REDUCE;
        if (!this._animationSettings.enable_animations || reducedMotion)
            return;

        // A moving segment indicates activity without implying a percentage.
        const transition = new Clutter.PropertyTransition({
            property_name: 'translation-x',
            interval: new Clutter.Interval({value_type: GObject.TYPE_FLOAT}),
            duration: 1400,
            progress_mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            repeat_count: -1,
            auto_reverse: true,
        });
        pulse.translation_x = 0;
        transition.set_from(0);
        transition.set_to(travel);
        pulse.add_transition('usb-activity', transition);
    }

    _updateIndicator() {
        const activeDevices = new Map();
        for (const [dev, {label}] of this._removableDevices) {
            const st = this._devStats.get(dev);
            if (!st?.wasWriting) continue;
            // Partitions share whole-disk counters; count each physical disk once.
            const disk = toParentDisk(dev);
            const device = activeDevices.get(disk);
            if (device)
                device.label += ` / ${label}`;
            else
                activeDevices.set(disk, {label, st});
        }

        for (const dev of this._deviceRows.keys()) {
            if (!activeDevices.has(dev))
                this._removeDeviceRow(dev);
        }

        if (activeDevices.size === 0) {
            this._indicator.menu.close();
            this._indicator.hide();
            return;
        }

        let totalRate = 0;
        for (const [dev, {label, st}] of activeDevices) {
            const row = this._deviceRows.get(dev) ?? this._createDeviceRow(dev);
            const rate = st.deltaBytesThisTick / POLL_INTERVAL_SECONDS;
            totalRate += rate;
            const written = GLib.format_size_full(st.totalBytesThisBurst, GLib.FormatSizeFlags.IEC_UNITS);
            const speed = GLib.format_size_full(rate, GLib.FormatSizeFlags.IEC_UNITS);
            row.name.set_text(label);
            row.details.set_text(`${written} written · ${speed}/s`);
            row.status.set_text(st.idleTicks > 0 ? 'Waiting for writes…' : 'Writing…');
            row.item.accessible_name = `${label}: ${row.details.text}. ${row.status.text}`;
        }

        const speed = GLib.format_size_full(totalRate, GLib.FormatSizeFlags.IEC_UNITS);
        this._label.set_text(totalRate > 0 ? `${speed}/s` : 'Waiting…');
        this._indicator.accessible_name = `USB write activity: ${activeDevices.size} active, ${speed}/s`;
        this._indicator.show();
    }

    // ── UDisks2 D-Bus integration ──────────────────────────────────────────

    _connectUDisks2() {
        try {
            this._dbusConnection = Gio.bus_get_sync(Gio.BusType.SYSTEM, null);
        } catch (e) {
            logError(e, '[TrueUsbProgress] Could not get system D-Bus connection');
            return;
        }

        // Initial enumeration of existing objects
        this._enumerateUDisks2Objects();

        // Watch for objects added / removed while extension is active
        const addedId = this._dbusConnection.signal_subscribe(
            UDISKS2_BUS_NAME,
            DBUS_OBJMAN_IFACE,
            'InterfacesAdded',
            UDISKS2_OBJ_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            this._onInterfacesAdded.bind(this),
        );
        const removedId = this._dbusConnection.signal_subscribe(
            UDISKS2_BUS_NAME,
            DBUS_OBJMAN_IFACE,
            'InterfacesRemoved',
            UDISKS2_OBJ_PATH,
            null,
            Gio.DBusSignalFlags.NONE,
            this._onInterfacesRemoved.bind(this),
        );

        this._udisksSignalIds.push(addedId, removedId);
    }

    _disconnectUDisks2() {
        if (this._dbusConnection) {
            for (const id of this._udisksSignalIds)
                this._dbusConnection.signal_unsubscribe(id);
        }
        this._udisksSignalIds  = [];
        this._dbusConnection   = null;
    }

    /**
     * Call GetManagedObjects on UDisks2 to enumerate all current block devices
     * and find which ones are removable USB drives that are mounted.
     */
    _enumerateUDisks2Objects() {
        if (!this._dbusConnection) return;

        this._dbusConnection.call(
            UDISKS2_BUS_NAME,
            UDISKS2_OBJ_PATH,
            DBUS_OBJMAN_IFACE,
            'GetManagedObjects',
            null,
            new GLib.VariantType('(a{oa{sa{sv}}})'),
            Gio.DBusCallFlags.NONE,
            5000,
            null,
            (conn, res) => {
                try {
                    const reply  = conn.call_finish(res);
                    if (this._dbusConnection !== conn) return;
                    const [objects] = reply.deep_unpack();
                    this._processUDisks2Objects(objects);
                } catch (e) {
                    logError(e, '[TrueUsbProgress] GetManagedObjects failed');
                }
            },
        );
    }

    /**
     * Walk the UDisks2 object tree.  For each block device we check:
     *   1. Does it have a Block interface with a Drive property?
     *   2. Is that Drive removable with ConnectionBus == "usb"?
     *   3. Does it have a Filesystem interface (i.e. is it mounted)?
     * If all true → add to _removableDevices with a human-readable label.
     *
     * Label priority:  filesystem label (IdLabel) → drive model → dev name.
     */
    _processUDisks2Objects(objects) {
        // Build a drive-path → { isUsb, model } map first
        const driveInfo = {};
        for (const [objPath, ifaces] of Object.entries(objects)) {
            if (!objPath.startsWith('/org/freedesktop/UDisks2/drives/')) continue;
            const driveIface = ifaces[UDISKS2_DRIVE];
            if (!driveIface) continue;
            const removable      = driveIface['Removable']?.deep_unpack()      ?? false;
            const connectionBus  = driveIface['ConnectionBus']?.deep_unpack()  ?? '';
            const model          = driveIface['Model']?.deep_unpack()          ?? '';
            driveInfo[objPath]   = {
                isUsb : removable && connectionBus === 'usb',
                model : model.trim(),
            };
        }

        // Now check block devices
        this._removableDevices.clear();
        for (const [, ifaces] of Object.entries(objects)) {
            const blockIface = ifaces[UDISKS2_BLOCK];
            if (!blockIface) continue;

            const drivePath = blockIface['Drive']?.deep_unpack() ?? '/';
            const info      = driveInfo[drivePath];
            if (!info?.isUsb) continue;

            // Must have a Filesystem interface (partitions without mounts are ignored)
            if (!ifaces[UDISKS2_FS]) continue;

            const devVariant = blockIface['Device'];
            if (!devVariant) continue;
            const devName = devicePathToName(devVariant);
            if (!devName) continue;

            // Pick the best human-readable label
            const fsLabel = blockIface['IdLabel']?.deep_unpack()?.trim() ?? '';
            const label   = fsLabel || info.model || devName;

            this._removableDevices.set(devName, { label });
            log(`[TrueUsbProgress] Tracking USB device: /dev/${devName} ("${label}")`);
        }

        for (const dev of this._devStats.keys()) {
            if (!this._removableDevices.has(dev))
                this._devStats.delete(dev);
        }
        this._updateIndicator();
    }

    /** UDisks2 InterfacesAdded — re-enumerate so we pick up new mounts */
    _onInterfacesAdded(_conn, _sender, _objPath, _iface, _signal, _params) {
        this._enumerateUDisks2Objects();
    }

    /** UDisks2 InterfacesRemoved — re-enumerate so we drop unmounted devices */
    _onInterfacesRemoved(_conn, _sender, _objPath, _iface, _signal, _params) {
        this._enumerateUDisks2Objects();
    }

    // ── Polling ────────────────────────────────────────────────────────────

    _startPolling() {
        this._pollSourceId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT,
            POLL_INTERVAL_SECONDS,
            () => {
                this._tick();
                return GLib.SOURCE_CONTINUE;
            },
        );
    }

    _stopPolling() {
        if (this._pollSourceId !== null) {
            GLib.source_remove(this._pollSourceId);
            this._pollSourceId = null;
        }
    }

    /**
     * Called every POLL_INTERVAL_SECONDS.
     *
     * Each USB device runs its own independent two-phase state machine:
     *
     *   TRIGGER (Phase 1) — strict thresholds on write rate AND average I/O
     *     size.  Only large sequential writes (file copies) can start a burst.
     *     Small metadata writes are ignored.
     *
     *   SUSTAIN (Phase 2) — once triggered, ANY device write activity
     *     (even small sector changes or in-flight I/O) keeps the device's
     *     indicator alive.  This prevents flickering between writeback rounds.
     *
     *   DONE — a device's burst ends only after it is truly idle
     *     (zero sector changes AND zero in-flight I/O) for
     *     IDLE_TICKS_BEFORE_DONE consecutive ticks.  A notification fires
     *     naming only that specific device.
     */
    async _tick() {
        if (!this._indicator) return;                  // extension disabled mid-tick
        const deviceStates = this._devStats;

        if (this._removableDevices.size === 0) {
            this._updateIndicator();
            return;
        }

        // Names of devices that just finished their burst this tick
        const justFinished = [];

        // ── 1. Per-device delta analysis + state machine ──────────────────
        for (const [dev, devInfo] of this._removableDevices) {
            const stats = await getBlockWriteStats(dev);

            // Guard: extension may have been disabled during the async read
            if (this._devStats !== deviceStates) return;
            if (!this._removableDevices.has(dev)) continue;

            let st = this._devStats.get(dev);

            if (!st) {
                // First time seeing this device — store baseline
                st = {
                    prevWrites         : stats.writesCompleted,
                    prevSectors        : stats.sectorsWritten,
                    totalBytesThisBurst: 0,
                    deltaBytesThisTick : 0,
                    wasWriting         : false,
                    idleTicks          : 0,
                };
                this._devStats.set(dev, st);
                continue;
            }

            const deltaWrites  = stats.writesCompleted - st.prevWrites;
            const deltaSectors = stats.sectorsWritten  - st.prevSectors;
            const deltaBytes   = deltaSectors * 512;
            const inFlight     = stats.inFlight > 0;

            // Update cumulative counters
            st.prevWrites  = stats.writesCompleted;
            st.prevSectors = stats.sectorsWritten;

            // Classify activity for this device
            const hasActivity   = deltaWrites > 0 && deltaSectors > 0;
            const avgIOSize     = hasActivity ? deltaBytes / deltaWrites : 0;
            const isLargeWrite  = hasActivity &&
                                  deltaBytes >= MIN_WRITE_RATE_BYTES &&
                                  avgIOSize  >= MIN_AVG_IO_SIZE_BYTES;

            // Track this tick's delta for speed display
            st.deltaBytesThisTick = hasActivity ? deltaBytes : 0;

            if (hasActivity) {
                st.totalBytesThisBurst += deltaBytes;
            }

            // ── Per-device state machine ───────────────────────────────────
            if (!st.wasWriting) {
                // Phase 1: only large writes can start a burst
                if (isLargeWrite) {
                    st.wasWriting = true;
                    st.idleTicks  = 0;
                }
            } else {
                // Phase 2: any activity or in-flight keeps it alive
                if (hasActivity || inFlight) {
                    st.idleTicks = 0;
                } else {
                    st.idleTicks++;
                    if (st.idleTicks >= IDLE_TICKS_BEFORE_DONE) {
                        // This device is DONE
                        st.wasWriting          = false;
                        st.idleTicks           = 0;
                        st.totalBytesThisBurst = 0;
                        justFinished.push(devInfo.label);
                    }
                }
            }
        }

        // ── 2. Fire notifications for any devices that just finished ──────
        for (const name of justFinished) {
            this._notifySyncComplete(name);
        }

        this._updateIndicator();
    }

    // ── Notification ───────────────────────────────────────────────────────

    /**
     * Notify the user that a specific USB drive has finished syncing.
     * @param {string} driveName  Human-readable label of the drive
     */
    _notifySyncComplete(driveName) {
        const now = GLib.get_monotonic_time() / 1000; // µs → ms
        if (now - this._lastNotifyTime < NOTIFY_COOLDOWN_MS) return;
        this._lastNotifyTime = now;

        Main.notify(
            'USB Sync Complete',
            `Write cache flushed — safe to eject ${driveName}.`,
        );
    }
}
