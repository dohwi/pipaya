import { mount } from "svelte";
import "./app.css";
import "./lib/i18n.svelte";
import Root from "./Root.svelte";
import { installNoContextMenu } from "./lib/no-context-menu";
import { installRipple } from "./lib/ripple";
import { syncMicrophoneLanguage } from "./lib/microphone";
import { installTooltips } from "./lib/tooltip";
import { installTouchPress } from "./lib/touch-press";

installRipple();
installTooltips();
installTouchPress();
syncMicrophoneLanguage();
installNoContextMenu();

// Looping animations (spinners, pulses, shimmers) stop while the window is hidden; see `html.page-hidden` in app.css.
const syncHidden = () => document.documentElement.classList.toggle("page-hidden", document.hidden);
document.addEventListener("visibilitychange", syncHidden);
syncHidden();

mount(Root, { target: document.getElementById("app")! });
