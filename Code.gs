/**
 * SORTIFY – Google Apps Script backend
 * File: Code.gs  (paste into the .gs file named "Code")
 * Contains SERVER-SIDE JavaScript only. No CSS, no HTML.
 */

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------
var SORTIFY = {
  ROOT_FOLDER_NAME: 'SORTIFY_ORGANIZED_FILES',
  MAX_FILE_BYTES: 10 * 1024 * 1024,   // 10 MB per uploaded file
  MAX_BATCH_FILES: 100,               // files per ZIP / batch
  MAX_ZIP_BYTES: 45 * 1024 * 1024,    // total size allowed in one ZIP
  MAX_LIST_PER_FOLDER: 500,           // dashboard listing limit per category
  ZIP_NAME: 'SORTIFY_ORGANIZED_FILES.zip',
  BLOCKED_EXTENSIONS: ['exe', 'bat', 'cmd', 'com', 'msi', 'dll', 'scr', 'vbs', 'sh', 'ps1', 'jar'],
  // Order matters only for display. "others" is the fallback.
  CATEGORIES: [
    { id: 'documents', name: 'Documents', folder: 'Documents', extensions: ['pdf', 'docx', 'doc', 'txt', 'ppt', 'pptx', 'xlsx'] },
    { id: 'images', name: 'Images', folder: 'Images', extensions: ['jpg', 'jpeg', 'png', 'gif'] },
    { id: 'videos', name: 'Videos', folder: 'Videos', extensions: ['mp4', 'avi', 'mkv'] },
    { id: 'audio', name: 'Audio', folder: 'Audio', extensions: ['mp3', 'wav'] },
    { id: 'archives', name: 'Archives', folder: 'Archives', extensions: ['zip', 'rar'] },
    { id: 'code', name: 'Code', folder: 'Code', extensions: ['py', 'c', 'cpp', 'java', 'js', 'html', 'css'] },
    { id: 'others', name: 'Others', folder: 'Others', extensions: [] }
  ]
};

// ---------------------------------------------------------------------------
// Web App entry points
// ---------------------------------------------------------------------------

/**
 * GET request.
 * - Without parameters: returns the SORTIFY web page (index.html).
 * - With ?action=... : returns JSON, for example ?action=ping.
 */
function doGet(e) {
  var params = (e && e.parameter) ? e.parameter : {};
  if (params.action) {
    return jsonOutput_(handleRequest(params.action, params));
  }
  return HtmlService.createTemplateFromFile('index')
    .evaluate()
    .setTitle('SORTIFY – Intelligent File Organizer')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

/**
 * POST request. Body is JSON: { "action": "uploadFile", "payload": { ... } }
 * The frontend sends it as text/plain to avoid browser CORS preflight issues.
 */
function doPost(e) {
  try {
    var body = JSON.parse((e && e.postData && e.postData.contents) || '{}');
    return jsonOutput_(handleRequest(body.action, body.payload || {}));
  } catch (err) {
    return jsonOutput_({ ok: false, error: 'Invalid request: ' + err.message });
  }
}

/**
 * One router used by BOTH doPost (fetch) and google.script.run (HtmlService page).
 * Always returns a plain object, so the result can be sent back to the browser.
 */
function handleRequest(action, payload) {
  try {
    payload = payload || {};
    switch (action) {
      case 'ping':
        return { ok: true, message: 'SORTIFY backend is running.', time: new Date().toISOString() };
      case 'startBatch':
        return { ok: true, batchId: Utilities.getUuid() };
      case 'uploadFile':
        return uploadFile_(payload);
      case 'listOrganized':
        return listOrganized_();
      case 'createZip':
        return createZip_(payload);
      case 'clearWorkspace':
        return clearWorkspace_(payload);
      default:
        return fail_('Unknown action: ' + action);
    }
  } catch (err) {
    Logger.log('handleRequest error: ' + err);
    return fail_('Server error: ' + err.message);
  }
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

/**
 * Validates, classifies and stores ONE file.
 * payload: { batchId, fileName, mimeType, base64 }
 */
function uploadFile_(payload) {
  if (!payload.batchId || !payload.fileName || typeof payload.base64 !== 'string') {
    return fail_('Missing batchId, fileName or file data.');
  }

  var originalName = String(payload.fileName);
  var cleanName = sanitizeName_(originalName);
  if (!cleanName) {
    return fail_('The file name is not valid.');
  }

  var ext = getExtension_(cleanName);
  if (SORTIFY.BLOCKED_EXTENSIONS.indexOf(ext) !== -1) {
    return fail_('"' + originalName + '" is an unsupported executable or script type.');
  }

  var size = estimateBytes_(payload.base64);
  if (size === 0) {
    return fail_('"' + originalName + '" is empty.');
  }
  if (size > SORTIFY.MAX_FILE_BYTES) {
    return fail_('"' + originalName + '" is larger than 10 MB.');
  }

  var category = categoryFor_(ext);

  // The lock stops two uploads from creating the same file name at the same time.
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    var root = getOrCreateRootFolder_();
    var folder = getOrCreateFolder_(root, category.folder);
    var storedName = uniqueNameInFolder_(folder, cleanName);

    var bytes = Utilities.base64Decode(payload.base64);
    var blob = Utilities.newBlob(bytes, payload.mimeType || 'application/octet-stream', storedName);
    var file = folder.createFile(blob);
    file.setDescription(JSON.stringify({ batchId: payload.batchId, originalName: originalName }));

    return {
      ok: true,
      file: {
        id: file.getId(),
        name: storedName,
        originalName: originalName,
        renamed: storedName !== originalName,
        size: bytes.length,
        extension: ext,
        category: category.id,
        categoryName: category.name,
        folder: category.folder,
        status: category.id === 'others' ? 'unrecognized' : 'organized',
        url: file.getUrl()
      }
    };
  } finally {
    lock.releaseLock();
  }
}

/** Returns every organized file, grouped by category folder. */
function listOrganized_() {
  var categories = {};
  var total = 0;
  SORTIFY.CATEGORIES.forEach(function (cat) {
    categories[cat.folder] = [];
  });

  var root = findRootFolder_();
  if (root) {
    var folders = root.getFolders();
    while (folders.hasNext()) {
      var folder = folders.next();
      var key = folder.getName();
      if (!categories.hasOwnProperty(key)) continue;

      var files = folder.getFiles();
      var count = 0;
      while (files.hasNext() && count < SORTIFY.MAX_LIST_PER_FOLDER) {
        var file = files.next();
        categories[key].push({
          id: file.getId(),
          name: file.getName(),
          size: file.getSize(),
          url: file.getUrl(),
          folder: key
        });
        count++;
        total++;
      }
    }
  }
  return { ok: true, categories: categories, total: total, rootUrl: root ? root.getUrl() : '' };
}

/**
 * Packs the requested files into one ZIP.
 * payload: { fileIds: [ ... ] }  -> returns { name, base64, count }
 */
function createZip_(payload) {
  var ids = payload.fileIds;
  if (!ids || !ids.length) return fail_('No files selected for the ZIP.');
  if (ids.length > SORTIFY.MAX_BATCH_FILES) return fail_('Too many files for one ZIP (max ' + SORTIFY.MAX_BATCH_FILES + ').');

  var root = findRootFolder_();
  if (!root) return fail_('No organized files exist yet.');

  var blobs = [];
  var totalBytes = 0;
  for (var i = 0; i < ids.length; i++) {
    var file = DriveApp.getFileById(ids[i]);
    if (!isInsideRoot_(file, root)) {
      return fail_('"' + file.getName() + '" is outside the SORTIFY folder and cannot be downloaded here.');
    }
    totalBytes += file.getSize();
    if (totalBytes > SORTIFY.MAX_ZIP_BYTES) {
      return fail_('The selected files are too large for one ZIP (limit 45 MB).');
    }
    var categoryFolder = file.getParents().next().getName();
    var blob = file.getBlob();
    blob.setName(categoryFolder + '/' + file.getName()); // creates the folder inside the ZIP
    blobs.push(blob);
  }

  var zip = Utilities.zip(blobs, SORTIFY.ZIP_NAME);
  return {
    ok: true,
    name: SORTIFY.ZIP_NAME,
    count: blobs.length,
    base64: Utilities.base64Encode(zip.getBytes())
  };
}

/**
 * Moves the organized folder to Drive Trash. Nothing is deleted permanently,
 * and the frontend asks the user to confirm first.
 * payload: { confirm: true }
 */
function clearWorkspace_(payload) {
  if (!payload || payload.confirm !== true) {
    return fail_('Confirmation is required to clear the workspace.');
  }
  var root = findRootFolder_();
  if (!root) return { ok: true, message: 'Nothing to clear.' };
  root.setTrashed(true);
  return { ok: true, message: 'Organized files were moved to Google Drive Trash.' };
}

// ---------------------------------------------------------------------------
// Drive helpers
// ---------------------------------------------------------------------------

function findRootFolder_() {
  var it = DriveApp.getFoldersByName(SORTIFY.ROOT_FOLDER_NAME);
  return it.hasNext() ? it.next() : null;
}

function getOrCreateRootFolder_() {
  return findRootFolder_() || DriveApp.createFolder(SORTIFY.ROOT_FOLDER_NAME);
}

/** Reuses an existing category folder, so duplicates are never created. */
function getOrCreateFolder_(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

/** True when the file sits directly inside a category folder of the SORTIFY root. */
function isInsideRoot_(file, root) {
  var parents = file.getParents();
  if (!parents.hasNext()) return false;
  var categoryFolder = parents.next();
  var grand = categoryFolder.getParents();
  if (!grand.hasNext()) return false;
  return grand.next().getId() === root.getId();
}

/** Returns "report (2).pdf" if "report.pdf" already exists. Never overwrites. */
function uniqueNameInFolder_(folder, name) {
  var dot = name.lastIndexOf('.');
  var base = dot > 0 ? name.slice(0, dot) : name;
  var ext = dot > 0 ? name.slice(dot) : '';
  var candidate = name;
  var counter = 2;
  while (folder.getFilesByName(candidate).hasNext()) {
    candidate = base + ' (' + counter + ')' + ext;
    counter++;
  }
  return candidate;
}

// ---------------------------------------------------------------------------
// Classification and validation helpers
// ---------------------------------------------------------------------------

function getExtension_(name) {
  var dot = name.lastIndexOf('.');
  if (dot <= 0 || dot === name.length - 1) return '';
  return name.slice(dot + 1).toLowerCase();
}

function categoryFor_(ext) {
  for (var i = 0; i < SORTIFY.CATEGORIES.length; i++) {
    var cat = SORTIFY.CATEGORIES[i];
    if (cat.extensions.indexOf(ext) !== -1) return cat;
  }
  return SORTIFY.CATEGORIES[SORTIFY.CATEGORIES.length - 1]; // Others
}

/** Removes characters that Drive and common operating systems reject. */
function sanitizeName_(name) {
  return String(name)
    .replace(/[\\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim();
}

/** Estimates the decoded size of a Base64 string without decoding it. */
function estimateBytes_(base64) {
  var clean = String(base64).replace(/\s/g, '');
  if (!clean.length) return 0;
  var padding = clean.slice(-2) === '==' ? 2 : (clean.slice(-1) === '=' ? 1 : 0);
  return Math.floor(clean.length * 3 / 4) - padding;
}

// ---------------------------------------------------------------------------
// Response helpers
// ---------------------------------------------------------------------------

function fail_(message) {
  return { ok: false, error: message };
}

function jsonOutput_(object) {
  return ContentService.createTextOutput(JSON.stringify(object))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Used by <?!= include('style'); ?> and <?!= include('script'); ?> in index.html.
 * Returns the content of the style and script HTML files.
 */
function include (filename){
  return HtmlService
    .createHtmlOutputFromFile(filename)
    .getContent();
}