/** Save Blender's paste file on the computer that is viewing the page.

Ctrl+V in the 3D View reads copybuffer.blend from Blender's temporary folder.
theca.fr builds that file on the server, so the browser has to write it locally.
*/

const DB_NAME = "reactor-slice";
const STORE = "files";
const HANDLE_KEY = "blender-temp-dir";

type PermissionMode = "granted" | "denied" | "prompt";

type GrantedDirectory = FileSystemDirectoryHandle & {
  queryPermission(descriptor: { mode: "readwrite" }): Promise<PermissionMode>;
  requestPermission(descriptor: { mode: "readwrite" }): Promise<PermissionMode>;
};

type DirectoryPicker = (options: {
  id?: string;
  mode?: "readwrite";
}) => Promise<FileSystemDirectoryHandle>;

export class PasteCancelled extends Error {
  constructor() {
    super("Choose Blender's temporary folder so Ctrl+V can paste the model.");
    this.name = "PasteCancelled";
  }
}

export class FolderPickerMissing extends Error {
  constructor() {
    super("This browser cannot choose a folder.");
    this.name = "FolderPickerMissing";
  }
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) {
        request.result.createObjectStore(STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Could not open the browser database."));
  });
}

function readHandle(): Promise<FileSystemDirectoryHandle | null> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const request = db.transaction(STORE, "readonly").objectStore(STORE).get(HANDLE_KEY);
        request.onsuccess = () => resolve((request.result as FileSystemDirectoryHandle | undefined) ?? null);
        request.onerror = () => reject(request.error ?? new Error("Could not read the saved folder."));
      }),
  );
}

function storeHandle(handle: FileSystemDirectoryHandle): Promise<void> {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const request = db.transaction(STORE, "readwrite").objectStore(STORE).put(handle, HANDLE_KEY);
        request.onsuccess = () => resolve();
        request.onerror = () => reject(request.error ?? new Error("Could not remember the folder."));
      }),
  );
}

function directoryPicker(): DirectoryPicker | null {
  const picker = (window as Window & { showDirectoryPicker?: DirectoryPicker }).showDirectoryPicker;
  return typeof picker === "function" ? picker.bind(window) : null;
}

async function writable(handle: FileSystemDirectoryHandle): Promise<boolean> {
  const granted = handle as GrantedDirectory;
  const current = await granted.queryPermission({ mode: "readwrite" });
  if (current === "granted") return true;
  const asked = await granted.requestPermission({ mode: "readwrite" });
  return asked === "granted";
}

/** Folder Blender reads on paste. `again` always opens the folder chooser. */
export async function chooseBlenderFolder(again = false): Promise<FileSystemDirectoryHandle> {
  if (!again) {
    const saved = await readHandle().catch(() => null);
    if (saved && (await writable(saved))) return saved;
  }
  const pick = directoryPicker();
  if (!pick) throw new FolderPickerMissing();
  if (!again) {
    const accepted = window.confirm(
      "Choose the folder that contains the blender_ folders.\n\n" +
        "Do not open a blender_ folder. Stay in the folder that lists them and select that folder. It is usually named Temp.\n\n" +
        "In Blender this is Edit → Preferences → File Paths → Temporary Files.",
    );
    if (!accepted) throw new PasteCancelled();
  }
  let picked: FileSystemDirectoryHandle;
  try {
    picked = await pick({ id: "blender-temp", mode: "readwrite" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw new PasteCancelled();
    throw error;
  }
  if (picked.name.startsWith("blender_")) {
    throw new Error(
      "That folder is one Blender session. Go up one level and choose the folder that contains the blender_ folders. It is usually named Temp.",
    );
  }
  await storeHandle(picked);
  return picked;
}

export async function writeBlendFile(dir: FileSystemDirectoryHandle, bytes: ArrayBuffer): Promise<void> {
  const file = await dir.getFileHandle("copybuffer.blend", { create: true });
  const writableStream = await file.createWritable();
  await writableStream.write(bytes);
  await writableStream.close();
}

export function downloadBlend(bytes: ArrayBuffer): void {
  const blob = new Blob([bytes], { type: "application/octet-stream" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = "copybuffer.blend";
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}
