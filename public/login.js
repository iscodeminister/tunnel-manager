const form = document.getElementById("loginForm");
const input = document.getElementById("password");
const error = document.getElementById("loginError");
const button = document.getElementById("loginBtn");
const reveal = document.getElementById("reveal");

// Only return to a path on this site, never to another origin.
function nextUrl() {
  const next = new URLSearchParams(location.search).get("next") || "/";
  const safe = next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\") ? next : "/";
  // The browser keeps the #fragment across the redirect to this page; carry it on.
  return safe.includes("#") ? safe : safe + location.hash;
}

function showError(text) {
  error.textContent = text;
  error.hidden = false;
  input.setAttribute("aria-invalid", "true");
  input.select();
}

reveal.addEventListener("click", () => {
  const show = input.type === "password";
  input.type = show ? "text" : "password";
  reveal.setAttribute("aria-pressed", String(show));
  reveal.setAttribute("aria-label", show ? "Hide password" : "Show password");
  input.focus();
});

input.addEventListener("input", () => {
  error.hidden = true;
  input.removeAttribute("aria-invalid");
});

form.addEventListener("submit", async event => {
  event.preventDefault();
  if (button.disabled) return;
  if (!input.value) return showError("Enter the password.");
  button.disabled = true;
  button.textContent = "Signing in…";
  try {
    const response = await fetch("/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: input.value })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error ? data.error[0].toUpperCase() + data.error.slice(1) + "." : "Sign in failed.");
    location.replace(nextUrl());
  } catch (err) {
    showError(err.message === "Failed to fetch" ? "Could not reach the manager." : err.message);
    button.disabled = false;
    button.textContent = "Sign in";
  }
});

// Already signed in (or login is off): go straight to the dashboard.
fetch("/session").then(r => r.json()).then(s => {
  if (s.mode !== "password" || s.signedIn) location.replace(nextUrl());
}).catch(() => {});
