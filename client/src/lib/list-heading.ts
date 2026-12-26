import { createContext } from "svelte";

/** A list can fill a dialog or sit in a settings pane. The nearest modal decides where the
 * mounted detail draws its heading; nested dialogs never take over the parent's header. */
export interface ListHeading {
	readonly title: string;
	readonly onback: () => void;
	readonly disabled: boolean;
}

export const [getListHost, setListHost] = createContext<{
	readonly inHeader: boolean;
	show: (page: ListHeading) => () => void;
}>();
