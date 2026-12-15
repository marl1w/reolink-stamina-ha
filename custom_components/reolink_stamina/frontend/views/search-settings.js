import { adoptStyles, el, icon } from "../dom.js";
import { SHARED } from "../theme.js";

/** The setup guide for running the search engine on another computer. */
export const SEARCH_SETUP_URL = "https://github.com/skynet01/stamina-search";
const DATA_USAGE_URL = "https://developers.cloudflare.com/workers-ai/platform/data-usage/";
const PRICING_URL = "https://developers.cloudflare.com/workers-ai/platform/pricing/";
const USAGE_URL = "https://dash.cloudflare.com/?to=/:account/ai/workers-ai";

const guides = {
  visual_search: [
    "Copy the search_service folder to /addons/stamina_search on the Pi. Refresh the Home Assistant app store and install Stamina Search from Local apps.",
    "Enable AI search and save. Stamina starts the app and pairs it automatically.",
    "New detections add snapshots to the local index. Videos stay on the recorder.",
    "Turning search off clears the saved connection. It leaves existing snapshots on the search host.",
  ],
  search_external: [
    "Follow the setup guide to run Stamina Search in Docker on an always-on computer. In search_service, set STAMINA_BIND_IP and STAMINA_SEARCH_TOKEN in .env.",
    "Generate a private token with openssl rand -hex 32. Run docker compose up -d --build.",
    "Enter the service address and the same token here. Use HTTPS or a trusted private LAN.",
    "This service receives detection snapshots. An Ollama or OpenAI address alone cannot index recordings.",
  ],
  search_novelty: [
    "Learning what is normal counts detections: what kind, what hour, what day, how long. It does not look at pictures.",
    "This adds one signal that does. The search service compares each detection's snapshot with what that camera usually sees, and a snapshot unlike any recent one counts toward Unusual.",
    "The comparison uses the AI search index on your network. Nothing new is sent anywhere, and it does not identify anyone.",
    "The breakdown on a row shows it as Looks (AI search). If the search host is down, scoring carries on without it.",
  ],
};

const cloudLink = (text, href) => el("a", { text, href, target:"_blank", rel:"noopener noreferrer" });
const workers = () => cloudLink("Workers AI", USAGE_URL);

/** What each option means, shown under it rather than only behind the (i). */
function cloudHints(limit) {
  const cap = limit === 0 ? "Cloudflare checks are disabled on this host."
    : `Stamina allows up to ${limit ?? 100} image checks a day. Cloudflare measures usage separately.`;
  return el("div", {},
    el("p", {class:"hint small dim", text:"After the local search ranks your snapshots, a larger vision model at Cloudflare looks at the top ones and confirms or rejects each."}),
    el("details", {class:"more small dim"}, el("summary", {text:"Read more"}),
      el("ul", {class:"hints"},
        el("li", {text:"The local model ranks by likeness and can be fooled. The vision model reads the picture."}),
        el("li", {text:"Local search always runs. This only re-checks its top results. Without Cloudflare, the check uses the Moondream model on your search host if Ollama runs there. The Home Assistant app does not include it."}),
        el("li", {text:"This setting only allows the check. Each search has its own Double-check with Cloudflare box, off by default."}),
        el("li", {}, "Only that search's words and its top ten snapshots are sent. Cloudflare says Workers AI keeps no inputs or outputs after answering and does not train on them. ",
          cloudLink("Data usage", DATA_USAGE_URL)),
        el("li", {}, `${cap} Paid plans can charge for extra use. `,
          cloudLink("Check pricing", PRICING_URL), " or ", cloudLink("view usage", USAGE_URL), "."),
      )),
  );
}

function cloudSteps(external, configured) {
  const setup = configured ? [
    ["Your search host already has the Cloudflare account ID and token. No new token is needed."],
  ] : [
    ["Open ", workers(), ", choose your account and select ", el("b",{text:"Use REST API"}), "."],
    ["Copy the account ID. Choose Create a Workers AI API Token, review the account, then create and copy the token. ", cloudLink("Token setup help", "https://developers.cloudflare.com/workers-ai/get-started/rest-api/")],
    external ? [
      "On your search computer, open search_service/.env. Add these lines and replace the two placeholders.",
      el("pre",{text:"STAMINA_CF_ACCOUNT_ID=your_account_id\nSTAMINA_CF_API_TOKEN=your_token\nSTAMINA_CF_FREE_PLAN=true"}),
      "In that folder, run ", el("code",{text:"docker compose up -d"}), ".",
    ] : [
      "In Home Assistant, open Settings > Apps > Stamina Search > Configuration. Paste the account ID and API token into the Cloudflare fields. Turn on the free plan option, save and restart the app.",
    ],
  ];
  return [
    ...setup,
    ["Select ", el("b",{text:"Optional: double-check results with Cloudflare AI"}), " here and save."],
    ["Open Search footage, enter a description and check ", el("b",{text:"Double-check with Cloudflare"}), ". Look for Cloudflare on the results."],
  ];
}

const css = `
:host { display:contents; }
dialog, .guide { background:var(--rv-surface); color:var(--rv-text); border:1px solid var(--rv-line);
  border-radius:var(--rv-radius); box-shadow:var(--rv-shadow-lifted); box-sizing:border-box;
  font:inherit; padding:18px; }
dialog { width:min(460px, 94vw); max-height:88dvh; overscroll-behavior:contain; }
dialog::backdrop { background:rgba(0,0,0,.42); }
header, .option, footer { display:flex; align-items:center; justify-content:space-between; gap:8px; }
header { margin-bottom:8px; }
.option { min-height:46px; border-top:1px solid var(--rv-line); }
.option label { cursor:pointer; flex:1; display:flex; align-items:center; gap:10px; min-height:42px; font-weight:600; }
.hint { margin:-4px 0 10px 27px; line-height:1.4; }
.hints { line-height:1.4; }
.hints { padding-left:16px; margin:4px 0 0; }
.more { margin:-6px 0 10px 27px; }
.more summary { cursor:pointer; color:var(--rv-accent); width:max-content; padding:4px 0; }
.hints li+li { margin-top:4px; }
.hint a, .hints a { color:var(--rv-accent); text-decoration:underline; }
input[type=checkbox] { accent-color:var(--rv-accent); margin:0; width:17px; height:17px; }
input:not([type=checkbox]) { display:block; width:100%; background:var(--rv-surface-sunken); color:inherit;
  border:1px solid var(--rv-line); border-radius:var(--rv-radius-sm); font:inherit; padding:8px; margin:4px 0 12px; box-sizing:border-box; }
.guide { position:fixed; inset:auto; margin:0; width:min(340px, 92vw); max-height:78dvh;
  overflow:auto; font-size:13px; line-height:1.4; padding:12px 16px; }
.guide ul { padding-left:16px; margin:6px 0 0; }
.guide a { color:var(--rv-accent); text-decoration:underline; }
.guide pre { white-space:pre-wrap; font-size:11px; padding:6px; background:var(--rv-bg); }
.guide li+li { margin-top:6px; }
.guide li { overflow-wrap:anywhere; }
footer { margin-top:16px; }
.link { color:var(--rv-accent); text-align:left; }
[role=alert] { color:var(--error-color); }
`;

class SearchSettings extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({mode:"open"});
    adoptStyles(this.shadowRoot, SHARED + css);
    this._inputs = {};
    const option = (key, label) => {
      const input = this._inputs[key] = el("input", { type:"checkbox", onchange: () => this._sync() });
      const help = el("button", {
        type:"button", class:"icon-btn", "aria-label":"How to set up " + label, "aria-expanded":"false",
        onpointerenter: (e) => { if (e.pointerType === "mouse") this._show(help, key, label); },
        onpointerleave: () => this._soon(), onfocus: () => this._show(help, key, label),
        onblur: () => this._soon(),
        onclick: () => {
          if (this._pinned === help) return this._hide();
          this._show(help, key, label);
          this._pinned = help;
        },
      }, icon("mdi:information-outline"));
      return el("div", {class:"option"}, el("label", {}, input, label), help);
    };
    this._guide = el("aside", {class:"guide", id:"guide", popover:"manual", role:"tooltip",
      onpointerenter: () => clearTimeout(this._timer), onpointerleave: () => this._soon(),
      onfocusin: () => clearTimeout(this._timer), onfocusout: () => this._soon() });
    this._url = el("input", {type:"url", required:true, placeholder:"https://search.example.com", autocomplete:"off"});
    this._token = el("input", {type:"password", autocomplete:"new-password", minlength:32, maxlength:256});
    this._fields = el("div", {}, el("label", {}, "Service address", this._url),
      el("label", {}, "Service token", this._token));
    this._cloudHints = el("div");
    this._details = el("div", {},
      option("search_external", "Host AI search processing externally"),
      el("p", {class:"hint small dim"}, "Run the search engine in Docker on another always-on computer, for example when Home Assistant runs on a Pi that is too slow. It still stays on your network. ",
        cloudLink("Setup guide", SEARCH_SETUP_URL)),
      this._fields,
      option("search_cloudflare", "Optional: double-check results with Cloudflare AI"),
      this._cloudHints,
      option("search_novelty", "Optional: let learning notice unusual-looking snapshots"),
      el("p", {class:"hint small dim", text:"Adds one signal to Learning what is normal: how unlike a camera's usual view a detection's snapshot looks. It uses this AI search index. Everything else stays counting."}));
    this._error = el("div", {role:"alert"});
    this._save = el("button", {type:"submit", class:"btn btn--primary", text:"Save"});
    this._dialog = el("dialog", {"aria-labelledby":"settings-title",
      onclose: () => { this._hide(); this._token.value = ""; },
      onkeydown: (e) => {
        e.stopPropagation();
        if (e.key === "Escape" && this._anchor) { e.preventDefault(); this._hide(); }
      },
      onpointerdown: (e) => { if (!e.target.closest(".guide, .icon-btn")) this._hide(); },
    }, el("form", {onsubmit: (e) => { e.preventDefault(); this._submit(); }},
      el("header", {}, el("h2", {id:"settings-title",class:"h2",text:"AI search"}),
        el("button", {type:"button",class:"icon-btn","aria-label":"Close", onclick:()=>this._dialog.close()}, icon("mdi:close"))),
      option("visual_search", "Enable AI search"),
      el("p", {class:"hint small dim", text:"Find moments in your footage by describing them. The AI runs on your own hardware. Snapshots and searches are not sent anywhere unless you turn on the optional Cloudflare check below."}),
      this._details, this._error,
      el("footer", {}, el("button", {type:"button",class:"link",text:"All integration settings",
        onclick:()=>{ this._dialog.close(); this._navigate(); }}), this._save)), this._guide);
    this.shadowRoot.append(this._dialog);
  }

  _sync() {
    this._hide();
    this._details.hidden = !this._inputs.visual_search.checked;
    const external = !this._details.hidden && this._inputs.search_external.checked;
    this._fields.hidden = this._url.disabled = this._token.disabled = !external;
  }

  _show(anchor, key, title) {
    this._hide();
    this._anchor = anchor;
    anchor.setAttribute("aria-expanded","true");
    anchor.setAttribute("aria-describedby","guide");
    const external = this._inputs.search_external.checked;
    const paired = this._configured && external === this._savedExternal &&
      (!external || this._url.value === this._savedURL);
    const items = key === "search_cloudflare" ? cloudSteps(external, paired) : guides[key];
    this._guide.replaceChildren(el("strong",{text:title}), el("ul",{},items.map(item=>el("li",{},item))));
    this._guide.showPopover();
    this._guide.scrollTop = 0;
    const r = anchor.getBoundingClientRect();
    const g = this._guide;
    const x = Math.max(6, Math.min(r.right-g.offsetWidth, innerWidth-g.offsetWidth-6));
    const y = r.bottom+g.offsetHeight+8 < innerHeight ? r.bottom+5 : Math.max(6,r.top-g.offsetHeight-5);
    Object.assign(g.style, {left:x+"px",top:y+"px"});
  }

  _soon() {
    clearTimeout(this._timer);
    if (!this._pinned) this._timer = setTimeout(()=>this._hide(),180);
  }

  _hide() {
    clearTimeout(this._timer);
    this._anchor?.setAttribute("aria-expanded","false");
    this._anchor?.removeAttribute("aria-describedby");
    this._anchor = this._pinned = null;
    if (this._guide.matches(":popover-open")) this._guide.hidePopover();
  }

  async open(hass, navigate) {
    this._navigate = navigate;
    this._request = (settings) => hass.callWS({type:"reolink_stamina/search_settings", ...(settings ? {settings} : {})});
    let values;
    try { values = await this._request(); } catch { navigate(); return; }
    for (const [key,input] of Object.entries(this._inputs)) input.checked = values[key];
    this._configured = values.cloud_configured;
    this._cloudHints.replaceChildren(cloudHints(values.cloud_daily_limit));
    this._savedExternal = values.search_external;
    this._savedURL = this._url.value = values.search_url || "";
    this._token.placeholder = values.search_url ? "Leave blank to keep the saved token" : "";
    this._error.textContent = "";
    this._sync();
    this._dialog.showModal();
  }

  async _submit() {
    const fields = Object.fromEntries(Object.entries(this._inputs).map(([key,input])=>[key,input.checked]));
    if (!this._fields.hidden) {
      fields.search_url = this._url.value;
      fields.token = this._token.value;
    }
    this._save.disabled = true;
    try {
      await this._request(fields);
      this._dialog.close();
      this.dispatchEvent(new CustomEvent("search-saved", {detail:fields.visual_search}));
    } catch (err) {
      this._error.textContent = err.code === "missing_search_app" ? "Install Stamina Search on this Home Assistant host first." :
        err.code === "invalid_search" ? "Check the address and token. A new address needs a new token." :
        "Could not save search settings. Try again.";
    } finally { this._save.disabled = false; }
  }
}

if (!customElements.get("reolink-search-settings")) customElements.define("reolink-search-settings", SearchSettings);
