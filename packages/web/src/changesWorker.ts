import { EVENTS_URL, eventSourceStream, streamHub } from "./stream.ts";

// The shared worker of the tabs of the app: it holds one stream of GET /events for all of them.
const hub = streamHub(eventSourceStream(EVENTS_URL));
addEventListener("connect", (event) => hub.connect((event as MessageEvent).ports[0]!));
