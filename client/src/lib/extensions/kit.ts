/**
 * What a trusted component gets from `import { ... } from "pipaya"`: the app's own stores, translation and building
 * blocks. Components run in the app itself, so this is a convenience, not a boundary. Loaded together with the compiler.
 */
import { app } from "../store.svelte";
import { t, tc, getLang } from "../i18n";
import { getPane } from "../pane";
import { extensions } from "./host.svelte";
import { onDestroy } from "svelte";
import { componentShortcuts, type ShortcutRegistrar } from "./shortcuts";
import Icon from "../../components/ui/Icon.svelte";
import Button from "../../components/ui/Button.svelte";
import IconButton from "../../components/ui/IconButton.svelte";
import Badge from "../../components/ui/Badge.svelte";
import Switch from "../../components/ui/Switch.svelte";
import Pin from "../../components/ui/Pin.svelte";
import StatusDot from "../../components/ui/StatusDot.svelte";
import Modal from "../../components/ui/Modal.svelte";
import ModalHeader from "../../components/ui/ModalHeader.svelte";
import DialogBody from "../../components/ui/DialogBody.svelte";
import DialogFooter from "../../components/ui/DialogFooter.svelte";
import ConfirmDialog from "../../components/ui/ConfirmDialog.svelte";
import PickerModal from "../../components/ui/PickerModal.svelte";
import PickerOption from "../../components/ui/PickerOption.svelte";
import FormField from "../../components/ui/FormField.svelte";
import SettingRow from "../../components/ui/SettingRow.svelte";
import ListGroup from "../../components/ui/ListGroup.svelte";
import ListItem from "../../components/ui/ListItem.svelte";
import ListBack from "../../components/ui/ListBack.svelte";
import ExtrasIntro from "../../components/ui/ExtrasIntro.svelte";
import EmptyState from "../../components/ui/EmptyState.svelte";
import Select from "../../components/ui/Select.svelte";
import Segmented from "../../components/ui/Segmented.svelte";
import Accordion from "../../components/ui/Accordion.svelte";
import Notice from "../../components/ui/Notice.svelte";
import Markdown from "../../components/chat/Markdown.svelte";
import SearchField from "../../components/ui/SearchField.svelte";
import ExtensionView from "../../components/extensions/ExtensionView.svelte";
import { fadeIn, fadeOut, surfaceIn, surfaceOut, collapseIn, collapseOut, reduced } from "../motion";

/**
 * `shortcuts.register` is released with the component that called it (during init or in an `$effect`).
 * `ext.data` / `ext.settings` are getters: read them inside the component (markup, $derived, $effect) to stay reactive.
 * `ext.assets` holds the package's design files as `data:` URLs (`<img src={ext.assets["logo.svg"]}>`).
 */
export function kit(id: string, data: () => unknown, settings: () => Record<string, unknown>, assets: Readonly<Record<string, string>> = {}, registerShortcut?: ShortcutRegistrar, currentCombo?: (owner: string, id: string) => string | null): Record<string, unknown> {
	const ext = {
		id,
		assets: Object.freeze({ ...assets }),
		get data() { return data(); },
		get settings() { return settings(); },
		get language() { return getLang(); },
		get dark() { return app.prefs.resolvedDark; },
	};
	return {
		ext, app, extensions, t, tc, getPane,
		// `shortcuts.register({ id, label, combo }, { down, up })` -> remove function; needs the `shortcuts` permission
		shortcuts: componentShortcuts(registerShortcut ?? (() => { throw new Error("shortcuts are not available here"); }), onDestroy),
		/**
		 * The combo a shortcut works with right now (the user's change, else its default), for tooltips: `""` when it has
		 * none (cleared, or shipped without one and not set yet), `null` when there is no such shortcut. Reactive: read it
		 * in markup, `$derived` or an `$effect` and it updates as soon as the user changes the combo in Settings.
		 */
		get currentShortcut() { return (sid: string) => currentCombo?.(id, sid) ?? null; },
		// building blocks, so a component looks like the app without copying its markup
		Icon, Button, IconButton, Badge, Switch, Pin, StatusDot, Select, Segmented, Accordion, Notice, Markdown, SearchField,
		Modal, ModalHeader, DialogBody, DialogFooter, ConfirmDialog, PickerModal, PickerOption,
		FormField, SettingRow, ListGroup, ListItem, ListBack, ExtrasIntro, EmptyState,
		// the declarative renderer, for a component that mixes its own look with plain nodes
		ExtensionView,
		// the app's motion, so a popover enters and leaves like the built-in ones
		motion: Object.freeze({ fadeIn, fadeOut, surfaceIn, surfaceOut, collapseIn, collapseOut, reduced }),
	};
}
