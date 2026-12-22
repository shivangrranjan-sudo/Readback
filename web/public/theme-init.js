// separate file, not inline: the CSP forbids inline scripts
(function () {
  try {
    // migrate keys saved under the old project name
    // snapshot keys first, removing them reorders localStorage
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
    // apply theme before first paint, keep in sync with src/theme.tsx
    var t = localStorage.getItem("readback.theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
  } catch (e) {
    /* storage unavailable: follow the system setting */
  }
})();
