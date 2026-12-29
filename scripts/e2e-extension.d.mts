/** Folder of the pinned extension build (its `dist` is what a browser loads). */
export function pinnedExtensionDir(): string;
/** Build it unless it is there already. Returns the `dist` folder. */
export function buildPinnedExtension(): string;
