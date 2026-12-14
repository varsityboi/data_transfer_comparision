/**
 * "Your own file…" on the senders (/send/a, b, c, d): send a real file from the laptop instead of
 * a generated test file. The receivers already rebuild any file, check it against the SHA-256 in
 * the setup QR and offer it for download.
 *
 *   OwnFile.attach(select)   adds the "Your own file…" choice (and a hidden file picker) to the
 *                            page's test-file list
 *   await OwnFile.read(select) -> { name, bytes, own }   the chosen test file or own file
 *   OwnFile.label(name)      the name for the stats posted to the server: test file names as they
 *                            are, anything else as "own file" (your file names stay private)
 *   OwnFile.setupName(name)  the name for the setup QR: at most 60 characters, keeping the extension
 *
 * Limit: 32 MB. cimbar's fountain header stores the file size in 25 bits (32 MB after
 * compression), so the same limit is used for every method.
 */
var OwnFile = (function () {
  const VALUE = "__own__";
  const MAX = 32 * 1024 * 1024;
  let file = null;

  function sizeText(n) {
    return n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB";
  }

  function attach(select) {
    const input = document.createElement("input");
    input.type = "file";
    input.id = "own-file-input";
    input.hidden = true;
    select.after(input);
    const note = document.createElement("span");
    note.className = "own-file-note";
    input.after(note);

    const opt = new Option("Your own file…", VALUE);
    select.add(opt);
    let last = select.value;

    select.addEventListener("change", () => {
      if (select.value === VALUE) {
        if (!file) input.click(); // ask for a file the first time
      } else {
        last = select.value;
      }
      if (select.value === VALUE && file) note.innerHTML = ' <a href="#">choose another</a>';
      else if (select.value !== VALUE) note.textContent = "";
    });
    // pick again: a second click on the chosen option does not fire "change", so offer a link
    note.addEventListener("click", (e) => {
      if (e.target.tagName === "A") {
        e.preventDefault();
        input.click();
      }
    });
    input.addEventListener("cancel", () => {
      if (!file) select.value = last;
    });
    input.addEventListener("change", () => {
      const f = input.files && input.files[0];
      if (!f) {
        if (!file) select.value = last;
        return;
      }
      if (f.size > MAX) {
        note.textContent = "⚠ " + f.name + " is " + sizeText(f.size) + ": the limit is 32 MB.";
        input.value = "";
        if (!file) select.value = last;
        return;
      }
      file = f;
      opt.textContent = "Your file: " + f.name + " (" + sizeText(f.size) + ")";
      select.value = VALUE;
      note.innerHTML = ' <a href="#">choose another</a>';
    });
  }

  async function read(select) {
    if (select.value !== VALUE) {
      return { name: select.value, bytes: TestFiles.generate(select.value), own: false };
    }
    if (!file) throw new Error("Choose a file first (Your own file…).");
    // an own file that happens to share a test file's name would be checked against the test
    // file's hash on the phone, so give it another name
    const name = TestFiles.find(file.name) ? "own-" + file.name : file.name;
    return { name, bytes: new Uint8Array(await file.arrayBuffer()), own: true };
  }

  function label(name) {
    return name && TestFiles.find(name) ? name : "own file";
  }

  function setupName(name) {
    if (!name || name.length <= 60) return name;
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 10 ? name.slice(dot) : "";
    return name.slice(0, 60 - ext.length) + ext;
  }

  return { attach, read, label, setupName, MAX };
})();
