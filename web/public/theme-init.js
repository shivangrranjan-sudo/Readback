// separate file, not inline: the CSP forbids inline scripts
(function () {
  try {
    // apply theme before first paint, keep in sync with src/theme.tsx
    var t = localStorage.getItem("readback.theme");
    if (t === "light" || t === "dark") document.documentElement.setAttribute("data-theme", t);
  } catch (e) {
    /* storage unavailable: follow the system setting */
  }
})();
