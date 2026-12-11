import { Directory, File, Paths } from "expo-file-system";
import { Platform } from "react-native";

const folderName = "fox-focus";
const fileName = "workspace-snapshot.json";
const webKey = "fox-focus.workspace-snapshot";

function webStore(): Storage | null {
  if (Platform.OS !== "web") return null;
  try {
    return globalThis.localStorage;
  } catch {
    return null;
  }
}

function snapshotFile(): File | null {
  try {
    const folder = new Directory(Paths.document, folderName);
    if (!folder.exists) folder.create({ intermediates: true, idempotent: true });
    return new File(folder, fileName);
  } catch {
    return null;
  }
}

export async function readSnapshotText(): Promise<string | null> {
  try {
    const file = snapshotFile();
    if (file?.exists) return await file.text();
  } catch {
    return webStore()?.getItem(webKey) ?? null;
  }
  return webStore()?.getItem(webKey) ?? null;
}

export async function writeSnapshotText(raw: string): Promise<void> {
  try {
    const file = snapshotFile();
    if (file) {
      if (!file.exists) file.create({ intermediates: true });
      await file.write(raw);
      return;
    }
  } catch {
  }
  try {
    webStore()?.setItem(webKey, raw);
  } catch {
  }
}

export async function clearSnapshotText(): Promise<void> {
  try {
    const file = snapshotFile();
    if (file?.exists) {
      file.delete();
      return;
    }
  } catch {
  }
  try {
    webStore()?.removeItem(webKey);
  } catch {
  }
}
