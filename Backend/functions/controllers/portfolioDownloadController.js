const archiver = require("archiver");
const { db: adminDb, bucket } = require("../firebase");

// Folder names inside the zip
const FOLDERS = {
  evidence: "Bewijsstukken",
  unlinked: "Bewijsstukken/Niet gekoppeld",
  certificate: "Certificaten en diploma's",
  education: "Opleidingen",
  other: "Overige documenten",
};

// Characters that are not allowed in file names on Windows/macOS, plus control characters
const sanitizeSegment = (value, fallback) => {
  const cleaned = Array.from(String(value || ""))
    .map((ch) => (ch.charCodeAt(0) < 32 ? " " : ch))
    .join("")
    .replace(/[\\/:*?"<>|]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 120);
  return cleaned || fallback;
};

const extensionOf = (name) => {
  const match = /\.([a-z0-9]{1,8})$/i.exec(String(name || ""));
  return match ? `.${match[1].toLowerCase()}` : "";
};

// Display name of the upload, keeping the extension of the stored file so it opens correctly.
const buildFileName = (upload) => {
  const storedName = String(upload.storagePath || "").split("/").pop() || "";
  const ext = extensionOf(upload.fileName) || extensionOf(storedName);
  let base = sanitizeSegment(upload.name || upload.displayName || upload.fileName, "") ||
    sanitizeSegment(storedName.replace(/^\d+-(\d+-)?/, ""), "bestand");
  if (ext && !base.toLowerCase().endsWith(ext)) base += ext;
  return base;
};

// Look up competency titles (root collection or traject subcollection) for folder names.
async function loadCompetencyFolders(uploads) {
  const wanted = new Map();
  uploads.forEach((upload) => {
    if (upload.competencyId) wanted.set(upload.competencyId, upload.trajectId || null);
  });
  const folders = new Map();
  await Promise.all(
    [...wanted.entries()].map(async ([competencyId, trajectId]) => {
      let data = null;
      try {
        const rootSnap = await adminDb.collection("competencies").doc(competencyId).get();
        if (rootSnap.exists) data = rootSnap.data();
        if (!data && trajectId) {
          const subSnap = await adminDb.collection("trajects").doc(trajectId).collection("competencies").doc(competencyId).get();
          if (subSnap.exists) data = subSnap.data();
        }
      } catch (_) {
        data = null;
      }
      const label = [data?.code, data?.title].filter(Boolean).join(" ");
      folders.set(competencyId, `${FOLDERS.evidence}/${sanitizeSegment(label, `Competentie ${competencyId}`)}`);
    })
  );
  return folders;
}

function folderFor(upload, competencyFolders) {
  if (upload.type === "certificate") return FOLDERS.certificate;
  if (upload.type === "education-attachment") return FOLDERS.education;
  if (upload.type === "other") return FOLDERS.other;
  if (upload.competencyId) return competencyFolders.get(upload.competencyId) || FOLDERS.evidence;
  return FOLDERS.unlinked;
}

// GET /customer/portfolio/download: zip with every file the signed-in candidate uploaded.
// Only the candidate's own uploads (users/{uid}/uploads) are included, and only files under their own storage folders.
exports.downloadPortfolio = async (req, res) => {
  const uid = req.user?.uid;
  if (!uid) return res.status(401).json({ error: "Niet ingelogd" });

  let uploads;
  try {
    const snapshot = await adminDb.collection("users").doc(uid).collection("uploads").get();
    uploads = snapshot.docs.map((doc) => ({ id: doc.id, ...doc.data() }));
  } catch (error) {
    console.error("[portfolio-download] loading uploads failed", error);
    return res.status(500).json({ error: "Kon je bestanden niet ophalen" });
  }

  // Never read outside the candidate's own folders, whatever the upload document says.
  const ownPrefixes = [`user_uploads/${uid}/`, `certificates/${uid}/`, `educationItems/${uid}/`];
  const seenPaths = new Set();
  const files = uploads.filter((upload) => {
    const storagePath = typeof upload.storagePath === "string" ? upload.storagePath : "";
    if (!storagePath || seenPaths.has(storagePath)) return false;
    if (!ownPrefixes.some((prefix) => storagePath.startsWith(prefix))) return false;
    seenPaths.add(storagePath);
    return true;
  });

  if (files.length === 0) {
    return res.status(404).json({ error: "Je hebt nog geen bestanden geüpload" });
  }

  const competencyFolders = await loadCompetencyFolders(files);

  const today = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "application/zip");
  res.setHeader("Content-Disposition", `attachment; filename="portfolio-${today}.zip"`);
  res.setHeader("Cache-Control", "no-store");

  // Files are mostly PDFs and images that are already compressed: store them as-is, which is much faster.
  const archive = archiver("zip", { store: true });
  const missing = [];
  archive.on("warning", (error) => console.warn("[portfolio-download] warning", error));
  archive.on("error", (error) => {
    console.error("[portfolio-download] archive error", error);
    res.destroy(error);
  });
  archive.pipe(res);

  let aborted = false;
  res.on("close", () => {
    if (!res.writableFinished) aborted = true;
  });

  const usedNames = new Set();
  for (const upload of files) {
    if (aborted) break; // the candidate cancelled the download
    const folder = folderFor(upload, competencyFolders);
    const fileName = buildFileName(upload);
    // Avoid duplicate names in the same folder: "verslag.pdf", "verslag (2).pdf", ...
    let entryName = `${folder}/${fileName}`;
    for (let n = 2; usedNames.has(entryName.toLowerCase()); n += 1) {
      const ext = extensionOf(fileName);
      entryName = `${folder}/${fileName.slice(0, fileName.length - ext.length)} (${n})${ext}`;
    }
    usedNames.add(entryName.toLowerCase());

    try {
      // Download one file at a time to keep memory use low.
      const [contents] = await bucket.file(upload.storagePath).download();
      archive.append(contents, { name: entryName });
    } catch (error) {
      console.warn("[portfolio-download] skipping file", upload.storagePath, error?.code || error?.message);
      missing.push(entryName);
    }
  }

  if (missing.length > 0) {
    archive.append(
      `De volgende bestanden konden niet worden toegevoegd:\r\n\r\n${missing.join("\r\n")}\r\n`,
      { name: "Niet gelukt.txt" }
    );
  }

  await archive.finalize();
  return undefined;
};
