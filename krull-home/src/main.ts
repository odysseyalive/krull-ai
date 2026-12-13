// theme.css must load first so variables are defined when globals.css reads them
import "./styles/theme.css";
import "./styles/globals.css";
import { defineRoute, mountRouter } from "./lib/router";
import { HomePage } from "./pages/home";
import { SettingsPage } from "./pages/settings";
import { LibraryPage } from "./pages/library";
import { AboutPage } from "./pages/about";
import { GrowPage } from "./pages/grow";

const app = document.getElementById("app")!;

defineRoute("/", () => HomePage());
defineRoute("/settings", () => SettingsPage());
defineRoute("/library", () => LibraryPage());
defineRoute("/about", () => AboutPage());
defineRoute("/autopoiesis", () => GrowPage());
// Old name: render the same page and show the new URL.
defineRoute("/grow", () => {
  window.history.replaceState({}, "", "/autopoiesis");
  return GrowPage();
});

void mountRouter(app);
