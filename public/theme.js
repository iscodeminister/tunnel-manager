// Applies the saved theme before first paint to avoid a flash. Loaded as a blocking script.
try {
  const theme = localStorage.getItem("tm-theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch { /* storage unavailable */ }
