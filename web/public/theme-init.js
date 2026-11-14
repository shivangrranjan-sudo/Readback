// Runs before the page first paints. Loaded as a separate file (not inline)
// because the Content-Security-Policy forbids inline scripts.
(function () {
  try {
    // One-time carry-over of settings saved under the project's former name
    // (sign-in token, theme, view choices), so renaming signs nobody out.
    // Snapshot the names first: adding and removing keys reorders localStorage.
    var names = [];
    for (var i = 0; i < localStorage.length; i++) names.push(localStorage.key(i));
    for (var j = 0; j < names.length; j++) {
      var old = names[j];
      if (old && old.indexOf("contractpulse.") === 0) {
        var key = "readback." + old.slice("contractpulse.".length);
        if (localStorage.getItem(key) === null) localStorage.setItem(key, localStorage.getItem(old));
        localStorage.removeItem(old);
      }
    }
    // Apply the saved colour theme, so a dark-mode user never sees a white flash.
    // Kept in sync with src/theme.tsx.
    var t = localStorage.getItem("readback.theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
  } catch (e) {
    /* storage unavailable: follow the system setting */
  }
})();
