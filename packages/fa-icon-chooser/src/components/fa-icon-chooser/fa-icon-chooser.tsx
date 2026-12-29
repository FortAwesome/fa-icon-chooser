import { Component, Element, Event, EventEmitter, h, Listen, Prop, State } from '@stencil/core';
import capitalize from 'lodash/capitalize';
import debounce from 'lodash/debounce';
import find from 'lodash/find';
import get from 'lodash/get';
import set from 'lodash/set';
import size from 'lodash/size';
import {
  buildDefaultIconsSearchResult,
  buildIconChooserResult,
  computeCacheKey,
  CONSOLE_MESSAGE_PREFIX,
  createFontAwesomeScriptElement,
  freeCdnBaseUrl,
  FamilyStyle,
  IconChooserResult,
  searchKitIconsToIconLookups,
  showcaseIconsToIconLookups,
  IconLookup,
  IconUpload,
  IconUploadLookup,
  isValidSemver,
  kitAssetsBaseUrl,
  kitFamilyStylesFromResponse,
  kitRevisionFromResponse,
  showcaseCacheKeyFromResponse,
  searchModeForPrefix,
  sortByPreference,
  UrlTextFetcher,
} from '../../utils/utils';
import { faSadTear, faTire } from '../../utils/icons';
import { slotDefaults, SlotDefaultsParams, SEARCH_FIELD_PLACEHOLDER_DEFAULT } from '../../utils/slots';
import { IconDefinition } from '../../utils/utils';

const DEFAULT_FAMILY_STYLES: Array<FamilyStyle> = [
  { family: 'classic', style: 'solid', prefix: 'fas' },
  { family: 'classic', style: 'regular', prefix: 'far' },
  { family: 'classic', style: 'brands', prefix: 'fab' },
];

export type QueryHandler = (document: string, variables?: object, options?: object) => Promise<any>;

type KitMetadata = {
  version: string;
  technologySelected: string;
  licenseSelected: string;
  name: string;
  kitRevision?: string | number;
  showcaseCacheKey?: string;
  iconUploads: Array<IconUpload> | null;
};

// GraphQL query used in kit mode to search a kit's subset (replaces the legacy
// top-level `search`). searchKit caps pageSize at 50, so to match the legacy
// `search(... first: 100)` reach we page through it: see updateKitQueryResults.
const SEARCH_KIT_PAGE_SIZE = 50;

const SEARCH_KIT_QUERY = `
query SearchKit($token: String!, $query: String!, $searchMode: KitSearchMode!, $page: Int!, $pageSize: Int!) {
  me {
    kit(token: $token) {
      searchKit(query: $query, searchMode: $searchMode, page: $page, pageSize: $pageSize) {
        page
        pageSize
        totalIconCount
        totalPageCount
        icons {
          __typename
          ... on IconWithVariants {
            name
            label
            unicodeHex
            variants {
              name
              unicodeHex
              familyStyle {
                family
                style
                prefix
              }
            }
          }
          ... on IconUpload {
            name
            unicodeHex
            width
            height
            pathData
          }
        }
      }
    }
  }
}`;

// GraphQL query used in kit mode for the opening showcase of one family-style
// (replaces defaultIconsSearchResult.json). One page of up to 80 official icons.
const SHOWCASE_ICONS_QUERY = `
query ShowcaseIcons($token: String!, $selector: FamilyStyleSelector!) {
  me {
    kit(token: $token) {
      showcaseIcons(selector: $selector, page: 1, pageSize: 80, limitPerFamilyStyle: 80) {
        page
        pageSize
        totalIconVariantCount
        totalPageCount
        iconVariants {
          name
          unicodeHex
          familyStyle {
            family
            style
            prefix
          }
        }
      }
    }
  }
}`;

// Lightweight kit-identity probe, run (never cached) before KIT_METADATA_QUERY. It
// selects only the fields that determine whether cached kit data is still fresh: the
// kit's revision and its showcase cache key. Folding these into KIT_METADATA_QUERY's
// and the showcase queries' cache keys busts stale cached data the moment the kit
// changes, so those larger queries can be cached without pinning a changed kit to an
// old response.
const KIT_REVISION_QUERY = `
      query KitRevision($token: String!) {
        me {
          kit(token: $token) {
            kitRevision
            showcaseCacheKey
          }
        }
      }
      `;

// GraphQL query used in kit mode to load a kit's metadata: its revision, showcase
// cache key, subset family-styles, release version, and uploads.
const KIT_METADATA_QUERY = `
      query KitMetadata($token: String!) {
        me {
          kit(token: $token) {
            kitRevision
            showcaseCacheKey
            familyStylesPaginated(page: 1, pageSize: 50) {
              familyStyles {
                familyStyle {
                  family
                  style
                  prefix
                }
              }
            }
            version
            technologySelected
            licenseSelected
            name
            permits {
              embedProSvg {
                prefix
                family
              }
            }
            release {
              version
            }
            iconUploads {
              name
              unicode
              version
              width
              height
              pathData
            }
          }
        }
      }
      `;

// The icon used to preview each family-style in the style picker. It's available in every
// official family-style, except for Brands, and has two visible layers in duotone styles.
const PREVIEW_ICON_NAME = 'envelope';
const BRANDS_PREVIEW_ICON_NAME = 'font-awesome';

/**
 * @slot fatal-error-heading - heading for fatal error message
 * @slot fatal-error-detail - details for fatal error message
 * @slot start-view-heading - heading for message on default view before search; in kit mode this default names the kit ("Add Icons from Your Font Awesome <kit name> Kit")
 * @slot start-view-detail - detail for message on default view before search; in kit mode this default points to fontawesome.com/kits for editing the kit
 * @slot initial-loading-view-heading - heading for initial loading view
 * @slot initial-loading-view-detail - detail for initial loading view
 * @slot search-field-label-free - Search Font Awesome Free Icons
 * @slot search-field-label-pro - Search Font Awesome Pro Icons
 * @slot search-field-placeholder - search field placeholder
 * @slot searching-free - Searching Free; in kit mode this default names the kit and token ("You're searching the icons in your <kit name> Kit (<kit token>) set to Font Awesome Version")
 * @slot searching-pro - Searching Pro; in kit mode this default names the kit and token (same as searching-free)
 * @slot kit-has-no-uploaded-icons - message about a kit having no icon uploads
 * @slot no-search-results-heading - no search results message heading
 * @slot no-search-results-detail - no seach results message detail
 * @slot suggest-icon-upload - message suggesting to try uploading a custom icon to a kit
 * @slot get-fontawesome-pro - message about getting Font Awesome Pro with link to fontawesome.com
 */
@Component({
  tag: 'fa-icon-chooser',
  styleUrl: 'fa-icon-chooser.css',
  shadow: true,
})
export class FaIconChooser {
  /**
   * The host element for this component's Shadow DOM.
   */
  @Element()
  host: HTMLElement;

  /**
   * A kit token identifying a kit in which to find icons. Takes precedent over
   * version prop if both are present.
   */
  @Prop()
  kitToken?: string;

  /**
   * Version to use for finding and loading icons when kitToken is not provided.
   * Must be a valid semantic version, as parsed by the [semver NPM](https://www.npmjs.com/package/semver),
   * like 5.5.13 or 6.0.0-beta1.
   */
  @Prop()
  version?: string;

  /**
   * Placeholder text for search form.
   *
   * Use this to provide translatable text.
   */
  @Prop()
  searchInputPlaceholder?: string;

  /**
   * Required callback function which is responsible for taking a given GraphQL
   * query document and returns a Promise that resolves to a JavaScript object
   * corresponding to the body of the associated network request, same as
   * what would be produced by [Response.json()](https://developer.mozilla.org/en-US/docs/Web/API/Response/json).
   *
   * The query document is compliant with the GraphQL API at [api.fontawesome.com](https://fontawesome.com/v5.15/how-to-use/graphql-api/intro/getting-started).
   *
   * The implementation is responsible for handling any authorization that may be
   * necessary to fulfill the request. For example, any time a kit is used to
   * drive the Icon Chooser, it will be necessary to authorize GraphQL API requests
   * sent to api.fontawesome.com with the [`kits_read` scope](https://fontawesome.com/v5.15/how-to-use/graphql-api/auth/scopes).
   *
   * An optional third `options` argument may be supplied: `{ cache?: boolean, cacheKey?: string }`.
   * In kit mode, the component requests caching of the kit metadata and of each family-style's
   * page of showcase icons, by passing `{ cache: true, cacheKey }`. It first runs a small,
   * `{ cache: false }` kit-identity probe (the kit's revision and showcase cache key); those
   * values are folded into the `cacheKey` of every cacheable kit request.
   * The `cacheKey` is a self-contained identity already derived from everything that affects the
   * response (the query document, its variables, and the kit's revision and showcase cache key).
   * An implementation that caches can therefore use `cacheKey` alone as its cache key, without
   * re-deriving identity from the query or variables — and, because the probe that supplies the
   * revision runs with `{ cache: false }`, a changed kit always yields a new `cacheKey`, so a long
   * TTL on the cacheable requests is safe and will not pin the component to a stale kit. Honor
   * `cache: false` (do not serve or store those responses from cache); implementations that ignore
   * `options` entirely still work correctly (they simply cache less, or not at all).
   */
  @Prop()
  handleQuery: QueryHandler;

  /**
   * Callback function that returns the text body of a response that
   * corresponds to an HTTP GET request for the given URL. For example, it
   * would be the result of [Response.text()](https://developer.mozilla.org/en-US/docs/Web/API/Response/text).
   */
  @Prop()
  getUrlText: UrlTextFetcher;

  /**
   * Callback function that allows filtering of familyStyles
   * prior to their use in the Icon Chooser.
   *
   * This allows for further restricting which familyStyles
   * are available to the end user, beyond the filtering that may already
   * be applied according to business logic or a kit's subset.
   * @param familyStyle
   * @returns boolean - return true to include the familyStyle, false to exclude it.
   */
  @Prop()
  includeFamilyStyle: (familyStyle: FamilyStyle) => boolean = _familyStyle => true;

  /**
   * Optional list of familyStyles, in order of preference.
   *
   * The first one that is available will be initially selected, and the style
   * picker will be sorted in this order, grouped by family. Any available
   * familyStyles that are not in this list are sorted alphabetically after those
   * that are.
   *
   * This only affects ordering. To restrict which familyStyles are available,
   * use `includeFamilyStyle`.
   *
   * When not provided, Classic Solid is initially selected, if available, and
   * the style picker is sorted alphabetically.
   */
  @Prop()
  familyStyleOrder?: Array<Pick<FamilyStyle, 'family' | 'style'>>;

  /**
   * For internal use when testing. This overrides the base URL to use for fetching
   * assets from a Kit. Under normal circumstances, this should not be set.
   * The default values will be set appropriately using pre-configured official CDN URLs.
   */
  @Prop()
  _assetsBaseUrl: string | undefined;

  /**
   * Clients of the Icon Chooser should listen for this event in order to handle
   * the result of the user's interaction.
   *
   * The emitted `IconChooserResult` will not include SVG data (as an `IconDefinition`) when
   * prohibited by the client's license.
   *
   * License terms for SVG icon data emitted are governed by the terms on the Font Awesome [plans page](https://fontawesome.com/plans),
   * which are elaborated on the Font Awesome [support page](https://fontawesome.com/support).
   */
  @Event({
    eventName: 'finish',
    composed: true,
    cancelable: true,
    bubbles: true,
  })
  finish: EventEmitter<IconChooserResult>;

  @State()
  query: string = '';

  @State()
  isQuerying: boolean = false;

  @State()
  isInitialLoading: boolean = false;

  // True while a network fetch for the selected family-style's showcase is in
  // flight (kit mode, opening view). Drives the same loading view as the initial
  // kit-metadata load so switching family-styles doesn't briefly flash the
  // "no results" message before the new showcase arrives.
  @State()
  isLoadingShowcase: boolean = false;

  @State()
  hasQueried: boolean = false;

  @State()
  icons: IconLookup[] = [];

  @State()
  kitMetadata: KitMetadata;

  @State()
  fatalError: boolean = false;

  // familyStyles starts empty, because it may be filtered not only by
  // what familyStyles are available for a given version and license of
  // Font Awesome, but also by external filtering. So there are no familyStyles
  // that are necessarily included.
  @State()
  familyStyles: object = {};

  // This should be populated as a reverse lookup when updating familyStyles.
  @State()
  prefixToFamilyStyle: { [key: string]: FamilyStyle } = {};

  @State()
  selectedFamily: string = 'classic';

  @State()
  selectedStyle: string = 'solid';

  @State()
  isStylePickerOpen: boolean = false;

  // Set when opening the style picker, to move focus to the selected style once it renders.
  shouldFocusSelectedStyle: boolean = false;

  svgApi?: any;

  svgFetchBaseUrl?: string;

  commonFaIconProps: any;

  defaultIcons: any;

  activeSlotDefaults: any = {};

  // Each fa-icon emits its definition only once, when it loads, so these must be
  // kept across renders.
  iconDefinitions: Map<string, IconDefinition> = new Map();

  embedSvgPrefixes: Set<string> = new Set([]);

  // Kit identity captured from the never-cached KIT_REVISION_QUERY probe. Both are folded
  // into the cacheKeys of the (cacheable) kit-metadata and showcase requests so an unchanged
  // kit reuses cached results and a changed kit (new revision or showcase cache key) refreshes
  // them.
  kitRevision?: string | number;
  showcaseCacheKey?: string;

  // In-memory, per-family-style cache of fetched showcase icons. Enables lazy
  // loading: each family-style's showcase is fetched at most once per component
  // lifetime (keyed by prefix), and re-selecting a style is instant.
  showcaseIconsByPrefix: { [prefix: string]: Array<IconLookup> } = {};

  // In-flight showcase fetches keyed by prefix. Concurrent requests for the same
  // family-style (e.g. rapid re-selection) share one network call, so we never
  // double-fetch a prefix.
  showcaseFetchesByPrefix: { [prefix: string]: Promise<void> } = {};

  // Monotonically increasing id stamped on each kit search. A search spans up to two
  // network round-trips, so a rapid family/style switch (or a new keystroke) can leave
  // an earlier, slower search resolving after a newer one. Each search captures its id
  // and only commits its results if it is still the latest, so a stale in-flight search
  // can never overwrite fresher results.
  searchRequestId: number = 0;

  familyNameToLabel(name: string): string {
    return name;
  }

  styleNameToLabel(name: string): string {
    return name;
  }

  getFamilies(): string[] {
    return sortByPreference(
      Object.keys(this.familyStyles),
      (this.familyStyleOrder || []).map(fs => fs.family),
    );
  }

  getStylesForFamily(family: string): string[] {
    return sortByPreference(
      Object.keys(this.familyStyles[family] || {}),
      (this.familyStyleOrder || []).filter(fs => fs.family === family).map(fs => fs.style),
    );
  }

  selectFamilyStyle(family: string, style: string): void {
    if (this.getPrefixForFamilyStyle(family, style)) {
      this.selectedFamily = family;
      this.selectedStyle = style;
      this.loadShowcaseForSelectionIfNeeded();
    }
  }

  toggleStylePicker(): void {
    this.isStylePickerOpen = !this.isStylePickerOpen;
    this.shouldFocusSelectedStyle = this.isStylePickerOpen;
  }

  closeStylePicker(): void {
    this.isStylePickerOpen = false;
    this.host.shadowRoot.querySelector<HTMLElement>('.style-picker-toggle')?.focus();
  }

  @Listen('click', { target: 'document' })
  onDocumentClick(e: MouseEvent): void {
    // The event is retargeted outside of the Shadow DOM, so look for the picker in its path.
    const isInStylePicker = e.composedPath().some(el => (el as HTMLElement).classList?.contains('style-picker'));

    if (this.isStylePickerOpen && !isInStylePicker) {
      this.isStylePickerOpen = false;
    }
  }

  onStylePickerFocusOut(e: FocusEvent): void {
    const picker = e.currentTarget as HTMLElement;

    if (e.relatedTarget && !picker.contains(e.relatedTarget as Node)) {
      this.isStylePickerOpen = false;
    }
  }

  onStylePickerKeyDown(e: KeyboardEvent): void {
    if (!this.isStylePickerOpen) {
      return;
    }

    if ('Escape' === e.key) {
      // Only close the picker, not a modal that the Icon Chooser may be in.
      e.preventDefault();
      e.stopPropagation();
      this.closeStylePicker();
      return;
    }

    const options = Array.from(this.host.shadowRoot.querySelectorAll<HTMLElement>('.style-option'));
    const current = options.indexOf(e.target as HTMLElement);

    if (current === -1) {
      return;
    }

    let next: HTMLElement | undefined;

    switch (e.key) {
      case 'ArrowRight':
        next = options[current + 1];
        break;
      case 'ArrowLeft':
        next = options[current - 1];
        break;
      case 'ArrowDown':
        next = this.closestOptionInNextRow(options[current], options.slice(current + 1));
        break;
      case 'ArrowUp':
        next = this.closestOptionInNextRow(options[current], options.slice(0, current).reverse());
        break;
      case 'Home':
        next = options[0];
        break;
      case 'End':
        next = options[options.length - 1];
        break;
      default:
        return;
    }

    e.preventDefault();
    next?.focus();
  }

  // Given the options following the current one, in the direction of navigation, finds the
  // one in the nearest other row that is horizontally closest to it.
  closestOptionInNextRow(current: HTMLElement, following: HTMLElement[]): HTMLElement | undefined {
    const { top, left } = current.getBoundingClientRect();
    const positions = following.map(option => ({ option, rect: option.getBoundingClientRect() })).filter(({ rect }) => rect.top !== top);
    const nextRow = positions.filter(({ rect }) => rect.top === positions[0].rect.top);
    nextRow.sort((a, b) => Math.abs(a.rect.left - left) - Math.abs(b.rect.left - left));
    return nextRow[0]?.option;
  }

  componentDidRender(): void {
    if (this.shouldFocusSelectedStyle) {
      this.shouldFocusSelectedStyle = false;
      this.host.shadowRoot.querySelector<HTMLElement>('.style-option[aria-selected="true"]')?.focus();
    }
  }

  // Kit-mode reaction to a family/style change. With no active search, lazily load the
  // newly selected family-style's opening showcase. With a search active, re-run it for
  // the new family-style: searchKit is mode-segregated (an OFFICIAL search never returns
  // custom uploads; a CUSTOM search never returns official icons), so a switch across the
  // official<->custom boundary leaves this.icons without any entry for the new prefix and
  // filteredIcons() would render empty until the user retypes. No-op in non-kit mode.
  loadShowcaseForSelectionIfNeeded(): void {
    if (!this.kitToken) {
      return;
    }

    if ('' === this.query) {
      this.fetchShowcaseForSelectedFamilyStyle().catch(e => console.error(e));
    } else {
      this.updateQueryResults(this.query).catch(e => console.error(e));
    }
  }

  getPrefixForFamilyStyle(family: string, style: string): string | undefined {
    return get(this.familyStyles, [family, style, 'prefix']);
  }

  getSelectedPrefix(): string | undefined {
    return this.getPrefixForFamilyStyle(this.selectedFamily, this.selectedStyle);
  }

  buildFamilyStyleReverseLookup(): void {
    const acc = {};

    for (const family in this.familyStyles) {
      for (const style in this.familyStyles[family]) {
        const prefix = this.familyStyles[family][style].prefix;
        acc[prefix] = { family, style, prefix };
      }
    }

    this.prefixToFamilyStyle = acc;
  }

  prefixToFamilyStylePathSegment(prefix: string): string | undefined {
    const family = get(this.prefixToFamilyStyle, [prefix, 'family']);
    const style = get(this.prefixToFamilyStyle, [prefix, 'style']);

    if (!family || !style) {
      return;
    }

    if ('duotone' === family && 'solid' === style) {
      return 'duotone';
    }

    return 'classic' === family ? style : `${family}-${style}`;
  }

  // Always run (never cached) before loadKitMetadata to capture the current kit identity.
  // Populates this.kitRevision and this.showcaseCacheKey, which are folded into the cache
  // keys of the (cacheable) kit-metadata and showcase queries so a changed kit busts their
  // caches. Because this probe is never cached, a host with a long metadata TTL can never
  // pin a stale revision/showcase cache key and starve those caches of a refresh.
  async loadKitRevision() {
    const response = await this.handleQuery(KIT_REVISION_QUERY, { token: this.kitToken }, { cache: false });

    if (get(response, 'errors')) {
      console.error('Font Awesome Icon Chooser GraphQL query errors', response.errors);
      throw new Error();
    }

    this.kitRevision = kitRevisionFromResponse(response);
    this.showcaseCacheKey = showcaseCacheKeyFromResponse(response);
  }

  async loadKitMetadata() {
    await this.loadKitRevision();

    const response = await this.handleQuery(
      KIT_METADATA_QUERY,
      { token: this.kitToken },
      {
        cache: true,
        cacheKey: computeCacheKey(KIT_METADATA_QUERY, this.kitToken, this.kitRevision, this.showcaseCacheKey),
      },
    );

    if (get(response, 'errors')) {
      console.error('Font Awesome Icon Chooser GraphQL query errors', response.errors);
      throw new Error();
    }

    const kit = get(response, 'data.me.kit');
    this.kitMetadata = kit;
    // this.kitRevision and this.showcaseCacheKey come from loadKitRevision's never-cached
    // probe, not from this (cacheable) response, whose values could be stale.

    // The kit's available family-styles are its subset (Kit.familyStylesPaginated), which
    // carries { family, style, prefix } directly. This is the authoritative selector of
    // which styles are offered — it replaces the prior permits/pro/lite filtering, and is
    // never widened by the release catalog, which could otherwise surface family-styles
    // the kit's subset excludes.
    const subsetFamilyStyles = kitFamilyStylesFromResponse(response);

    this.updateFamilyStyles(subsetFamilyStyles);

    // Determine which family-styles' SVGs may be embedded from the CDN. For a Pro kit
    // that's the permitted prefixes; otherwise it's the kit's subset official styles.
    const embedProSvg = get(kit, 'permits.embedProSvg', []);
    if (this.pro()) {
      embedProSvg.forEach(fs => this.embedSvgPrefixes.add(fs.prefix));
    } else {
      subsetFamilyStyles.forEach(fs => this.embedSvgPrefixes.add(fs.prefix));
    }

    const kitFamilyStyles = [];
    const iconUploads = get(response, 'data.me.kit.iconUploads', []);

    if (find(iconUploads, i => i.pathData.length === 1)) {
      kitFamilyStyles.push({ family: 'kit', style: 'custom', prefix: 'fak' });
    }

    if (find(iconUploads, i => i.pathData.length > 1)) {
      kitFamilyStyles.push({
        family: 'kit-duotone',
        style: 'custom',
        prefix: 'fakd',
      });
    }

    if (kitFamilyStyles.length > 0) {
      this.updateFamilyStyles(kitFamilyStyles);
    }
  }

  updateFamilyStyles(familyStyles: Array<any>) {
    for (const fs of familyStyles) {
      let shouldInclude = true;

      try {
        shouldInclude = this.includeFamilyStyle(fs);
      } catch {}

      if (shouldInclude) {
        set(this.familyStyles, [fs.family, fs.style, 'prefix'], fs.prefix);
      }
    }

    this.buildFamilyStyleReverseLookup();
    this.ensureSelectedFamilyStyleIsValid();
  }

  // Reconciles selectedFamily/selectedStyle with the current familyStyles. The
  // initial state defaults assume Classic Solid is available, but includeFamilyStyle
  // (or other filtering) may have removed it from the available familyStyles.
  // Without this, getSelectedPrefix would
  // return undefined and filteredIcons would render empty even when matches exist.
  ensureSelectedFamilyStyleIsValid(): void {
    const stylesObjectForSelectedFamily = this.familyStyles[this.selectedFamily] || {};
    const isSelectedFamilyStyleValid = stylesObjectForSelectedFamily.hasOwnProperty(this.selectedStyle);

    if (isSelectedFamilyStyleValid) {
      return;
    }

    const filteredFamilies = this.getFamilies();
    if (filteredFamilies.length === 0) return;
    const selectedFamily = filteredFamilies[0];
    const stylesForSelectedFamily = this.getStylesForFamily(selectedFamily);
    if (stylesForSelectedFamily.length === 0) return;
    this.selectedFamily = selectedFamily;
    this.selectedStyle = stylesForSelectedFamily[0];
  }

  // Selects the first available familyStyle in familyStyleOrder, if any. This must run
  // after all familyStyles have been added, including those for a kit's icon uploads,
  // since any of them could be the most preferred.
  selectPreferredFamilyStyle(): void {
    const preferred = (this.familyStyleOrder || []).find(({ family, style }) => !!this.getPrefixForFamilyStyle(family, style));

    if (preferred) {
      this.selectedFamily = preferred.family;
      this.selectedStyle = preferred.style;
    }
  }

  resolvedVersion() {
    return get(this, 'kitMetadata.release.version') || this.version;
  }

  pro(): boolean {
    return get(this, 'kitMetadata.licenseSelected') === 'pro';
  }

  async preload() {
    if (this.kitToken) {
      await this.loadKitMetadata();
    } else {
      this.updateFamilyStyles(DEFAULT_FAMILY_STYLES);
    }

    this.selectPreferredFamilyStyle();
  }

  // Any slot for which the client does not provide content will be assigned
  // a default. The defaults are computed from the (optional) kit token and name so
  // that kit-mode copy can name the kit; called with no/empty params (non-kit mode)
  // it yields the library-wide default copy.
  setupSlots(params: SlotDefaultsParams = {}) {
    const defaults = slotDefaults(params);
    for (const slotName in defaults) {
      const slotContentElement = this.host.querySelector(`[slot="${slotName}"]`);
      if (!slotContentElement) {
        this.activeSlotDefaults[slotName] = defaults[slotName];
      }
    }
  }

  slot(name: string) {
    return (this.activeSlotDefaults && this.activeSlotDefaults[name]) || <slot name={name}></slot>;
  }

  componentWillLoad() {
    this.buildFamilyStyleReverseLookup();

    if (!this.kitToken && !isValidSemver(this.version)) {
      console.error(`${CONSOLE_MESSAGE_PREFIX}: either a kit-token or valid semantic version is required.`, this);
      this.fatalError = true;
      return;
    }

    this.query = '';

    this.isInitialLoading = true;

    this.preload()
      .then(() => {
        // preload() has resolved, so kit metadata (including the kit name) is loaded.
        // Compute the default slot copy now so kit-mode copy can include the kit's
        // name and token; in non-kit mode these params are empty and the copy is
        // unchanged from the library-wide defaults.
        this.setupSlots({ kitToken: this.kitToken, name: get(this, 'kitMetadata.name') });

        const pro = this.pro();
        const baseUrl = this._assetsBaseUrl || (this.kitToken ? kitAssetsBaseUrl(pro) : freeCdnBaseUrl());
        const version = this.resolvedVersion();

        if (pro) {
          // For FA7+ and newer, use svg-objects endpoint with JSON format
          // For FA6 and older, use svgs endpoint with SVG format
          const majorVersion = parseInt(version.split('.')[0]);
          this.svgFetchBaseUrl = `${baseUrl}/releases/v${version}/${majorVersion >= 7 ? 'svg-objects' : 'svgs'}`;
        } else {
          // If we haven't already added prefixes for the Free familyStyles, add them now.
          if (this.embedSvgPrefixes.size === 0) {
            Object.keys(this.prefixToFamilyStyle).forEach(prefix => this.embedSvgPrefixes.add(prefix));
          }
        }

        const svgApi = get(window, 'FontAwesome');

        if (svgApi) {
          // If FA SVG/JS is already present in the outer DOM, just use it.
          return Promise.resolve(svgApi);
        } else {
          // Otherwise, we'll add it to the outer DOM, but disable it from doing
          // anything automated that would have global affect--other than assigning
          // itself to the global window.FontAwesome.
          return createFontAwesomeScriptElement(this.getUrlText, pro, this.resolvedVersion(), baseUrl, this.kitToken).then(scriptElement => {
            document.head.appendChild(scriptElement);
            return get(window, 'FontAwesome');
          });
        }
      })
      .then(async svgApi => {
        this.svgApi = svgApi;
        const dom = get(window, 'FontAwesome.dom');
        const style = document.createElement('STYLE');
        style.setAttribute('type', 'text/css');
        const css = document.createTextNode(dom.css());
        style.appendChild(css);
        this.host.shadowRoot.appendChild(style);

        this.commonFaIconProps = {
          svgApi: get(window, 'FontAwesome'),
          pro: this.pro(),
          svgFetchBaseUrl: this.svgFetchBaseUrl,
          kitToken: this.kitToken,
          getUrlText: this.getUrlText,
        };

        if (this.kitToken) {
          // Kit mode: the opening view is the kit's subset-aware showcase for the
          // currently selected family-style (loaded lazily), not the library-wide default.
          // A showcase fetch failure here is non-fatal, matching a later style switch: a
          // transient network blip on one family-style's showcase must not take down the
          // whole chooser. The error is logged and the (empty) showcase view still renders.
          await this.fetchShowcaseForSelectedFamilyStyle().catch(e => console.error(e));
        } else {
          this.defaultIcons = buildDefaultIconsSearchResult(this.familyStyles);
          this.setIcons(this.defaultIcons, this.iconUploadsAsIconUploadLookups());
        }

        this.isInitialLoading = false;
      })
      .catch(e => {
        // On a preload failure the fatal-error view is shown; ensure its slot copy is
        // populated (kit metadata may not have loaded, so kit-specific params may be
        // empty — the fatal-error copy is not kit-specific).
        this.setupSlots({ kitToken: this.kitToken, name: get(this, 'kitMetadata.name') });
        console.error(e);
        this.isInitialLoading = false;
        this.fatalError = true;
      });
  }

  async updateQueryResults(query: string) {
    if (size(query) === 0) return;

    this.isQuerying = true;

    // In kit mode, search the kit's subset via Kit.searchKit instead of the legacy
    // top-level `search`. Non-kit mode falls through to the legacy path below.
    if (this.kitToken) {
      await this.updateKitQueryResults(query);
      this.hasQueried = true;
      this.isQuerying = false;
      return;
    }

    const response = await this.handleQuery(
      `
      query Search($version: String!, $query: String!) {
        search(version: $version, query: $query, first: 100) {
          id
          label
          familyStylesByLicense {
            free {
              family
              style
            }
            pro {
              family
              style
            }
          }
        }
      }`,
      { version: this.resolvedVersion(), query },
    );

    const filteredIconUploads = this.iconUploadsAsIconUploadLookups().filter(({ iconName }) => {
      return iconName.indexOf(query) > -1;
    });

    let iconSearchResults = response;

    if (!Array.isArray(get(iconSearchResults, 'data.search'))) {
      console.warn(`${CONSOLE_MESSAGE_PREFIX}: search results may be inaccurate since 'handleQuery' returned an unexpected value:`, response);
      iconSearchResults = { data: { search: [] } };
    }

    this.setIcons(iconSearchResults, filteredIconUploads);

    this.hasQueried = true;
    this.isQuerying = false;
  }

  // Kit-mode search against Kit.searchKit. searchMode is CUSTOM for the kit's
  // custom-upload styles (fak/fakd) and OFFICIAL otherwise. For CUSTOM, the matched
  // names are resolved back to the kit's already-loaded uploads (which carry the
  // path data needed to render custom icons); for OFFICIAL, variants map directly
  // onto the { iconName, prefix } model.
  async updateKitQueryResults(query: string) {
    const requestId = ++this.searchRequestId;
    const prefix = this.getSelectedPrefix();
    const searchMode = searchModeForPrefix(prefix);

    const firstPage = await this.handleQuery(SEARCH_KIT_QUERY, {
      token: this.kitToken,
      query,
      searchMode,
      page: 1,
      pageSize: SEARCH_KIT_PAGE_SIZE,
    });

    const firstPageIcons = get(firstPage, 'data.me.kit.searchKit.icons');
    if (!Array.isArray(firstPageIcons)) {
      console.warn(`${CONSOLE_MESSAGE_PREFIX}: kit search results may be inaccurate since 'handleQuery' returned an unexpected value:`, firstPage);
    }

    const matchedIcons = searchKitIconsToIconLookups(firstPage);

    // searchKit caps pageSize at 50. If the result set is larger, fetch a second
    // page so we cover up to 100 icons (two pages), matching the legacy `search(first: 100)`.
    // Prefer the reported totals, but fall back to a full first page as the signal that
    // more may exist, in case those count fields are ever absent.
    const totalIconCount = get(firstPage, 'data.me.kit.searchKit.totalIconCount', 0);
    const totalPageCount = get(firstPage, 'data.me.kit.searchKit.totalPageCount', 0);
    const firstPageIsFull = Array.isArray(firstPageIcons) && firstPageIcons.length >= SEARCH_KIT_PAGE_SIZE;
    const hasMore = totalPageCount > 1 || totalIconCount > SEARCH_KIT_PAGE_SIZE || firstPageIsFull;

    if (hasMore) {
      const secondPage = await this.handleQuery(SEARCH_KIT_QUERY, {
        token: this.kitToken,
        query,
        searchMode,
        page: 2,
        pageSize: SEARCH_KIT_PAGE_SIZE,
      });

      if (!Array.isArray(get(secondPage, 'data.me.kit.searchKit.icons'))) {
        console.warn(`${CONSOLE_MESSAGE_PREFIX}: kit search results may be inaccurate since 'handleQuery' returned an unexpected value:`, secondPage);
      }

      matchedIcons.push(...searchKitIconsToIconLookups(secondPage));
    }

    // A newer search (family/style switch or a fresh keystroke) started while this one
    // was in flight; its results are authoritative, so drop these to avoid clobbering them.
    if (requestId !== this.searchRequestId) {
      return;
    }

    if ('CUSTOM' === searchMode) {
      const matchedNames = new Set(matchedIcons.map(({ iconName }) => iconName));
      this.icons = this.iconUploadsAsIconUploadLookups().filter(({ iconName }) => matchedNames.has(iconName));
    } else {
      this.icons = matchedIcons;
    }
  }

  iconUploadsAsIconUploadLookups(): Array<IconUploadLookup> {
    return get(this, 'kitMetadata.iconUploads', []).map(i => {
      const [prefix, pathData] = i.pathData.length > 1 ? ['fakd', i.pathData] : ['fak', i.pathData[0]];
      return { prefix, iconName: i.name, iconUpload: { ...i, pathData } };
    });
  }

  setIcons(searchResultIcons: any, iconUploads: Array<IconUploadLookup>) {
    this.icons = (get(searchResultIcons, 'data.search') || []).reduce((acc: Array<IconLookup>, result: any) => {
      const { id, familyStylesByLicense } = result;

      const familyStyles = this.pro() ? familyStylesByLicense.pro : familyStylesByLicense.free;

      familyStyles.map(fs => {
        const prefix = this.getPrefixForFamilyStyle(fs.family, fs.style);
        acc.push({
          iconName: id,
          prefix,
        });
      });

      return acc;
    }, iconUploads);
  }

  // Rebuild this.icons (the opening showcase view) from every family-style's
  // showcase fetched so far, plus the kit's uploaded custom icons. filteredIcons()
  // then narrows to the selected family-style's prefix for rendering.
  setShowcaseIcons() {
    const showcaseIcons = [].concat(...Object.keys(this.showcaseIconsByPrefix).map(prefix => this.showcaseIconsByPrefix[prefix]));

    this.icons = [...showcaseIcons, ...this.iconUploadsAsIconUploadLookups()];
  }

  // Kit-mode opening view for the currently selected family-style. Loads lazily:
  // custom (fak/fakd) styles come from the kit's uploads (no fetch); official styles
  // are fetched once per prefix and cached in-memory. The showcase request is cached
  // by the host under a self-contained cacheKey hashed from the query, its variables,
  // the kit revision, and the kit-provided showcaseCacheKey.
  async fetchShowcaseForSelectedFamilyStyle() {
    const prefix = this.getSelectedPrefix();

    if (!prefix) {
      return;
    }

    const isCustom = 'fak' === prefix || 'fakd' === prefix;

    if (!isCustom && !this.showcaseIconsByPrefix.hasOwnProperty(prefix)) {
      this.isLoadingShowcase = true;
      try {
        await this.fetchShowcaseForPrefix(prefix);
      } finally {
        // Only clear the loading flag if the user is still looking at this same
        // prefix. A fetch for a previously-selected prefix must not flip the flag
        // off while the current selection is still loading (would flash "no results").
        if (this.getSelectedPrefix() === prefix) {
          this.isLoadingShowcase = false;
        }
      }
    }

    // The showcase is the empty-query opening view. If the user has started typing
    // while this fetch was in flight (cleared the box, then typed again), an active
    // search now owns this.icons — committing the showcase here would clobber those
    // results until the next debounce tick. Leave the search results in place; when
    // the box is cleared again this runs afresh.
    if ('' === this.query) {
      this.setShowcaseIcons();
    }
  }

  // Fetch (at most once) the showcase for a single prefix, de-duplicating concurrent
  // callers: a request already in flight for the prefix is shared rather than re-issued.
  fetchShowcaseForPrefix(prefix: string): Promise<void> {
    if (this.showcaseIconsByPrefix.hasOwnProperty(prefix)) {
      return Promise.resolve();
    }

    if (!this.showcaseFetchesByPrefix[prefix]) {
      const variables = { token: this.kitToken, selector: { prefix } };
      const cacheKey = computeCacheKey(SHOWCASE_ICONS_QUERY, variables, this.kitRevision, this.showcaseCacheKey);

      this.showcaseFetchesByPrefix[prefix] = this.handleQuery(SHOWCASE_ICONS_QUERY, variables, { cache: true, cacheKey })
        .then(response => {
          this.showcaseIconsByPrefix = {
            ...this.showcaseIconsByPrefix,
            [prefix]: showcaseIconsToIconLookups(response),
          };
        })
        .finally(() => {
          delete this.showcaseFetchesByPrefix[prefix];
        });
    }

    return this.showcaseFetchesByPrefix[prefix];
  }

  updateQueryResultsWithDebounce = debounce(query => {
    this.updateQueryResults(query).catch(e => {
      console.error(e);
      this.fatalError = true;
    });
  }, 500);

  filteredIcons(): Array<IconLookup | IconUploadLookup> {
    const selectedPrefix = this.getSelectedPrefix();

    if (!selectedPrefix) {
      return [];
    }

    return this.icons.filter(({ prefix }) => prefix === selectedPrefix);
  }

  isV6() {
    const version = this.resolvedVersion();
    return version && version[0] === '6';
  }

  mayHaveIconUploads() {
    return this.pro();
  }

  hasIconUploads() {
    return size(get(this, 'kitMetadata.iconUploads'));
  }

  onSearchInputChange(e: any): void {
    this.query = e.target.value;
    if (size(this.query) === 0) {
      // Drop any search still pending from prior keystrokes so its results can't land
      // (and overwrite the showcase/default view) after the box has been cleared.
      this.updateQueryResultsWithDebounce.cancel();
      if (this.kitToken) {
        // Kit mode: return to the kit's curated showcase for the selected family-style.
        this.fetchShowcaseForSelectedFamilyStyle().catch(err => console.error(err));
      } else {
        this.setIcons(this.defaultIcons, this.iconUploadsAsIconUploadLookups());
      }
    } else {
      this.updateQueryResultsWithDebounce(this.query);
    }
  }

  preventDefaultFormSubmit(e) {
    e.preventDefault();
    e.stopPropagation();
  }

  labelForFamilyOrStyle(labelOrFamily: string): string {
    return labelOrFamily
      .split('-')
      .map(term => capitalize(term))
      .join(' ');
  }

  renderStylePreview(family: string, style: string, iconSize?: string) {
    const prefix = this.getPrefixForFamilyStyle(family, style);
    const upload = this.iconUploadsAsIconUploadLookups().find(lookup => lookup.prefix === prefix);

    return (
      <fa-icon
        {...this.commonFaIconProps}
        key={`preview-${prefix}`}
        size={iconSize}
        stylePrefix={prefix}
        familyStylePathSegment={this.prefixToFamilyStylePathSegment(prefix)}
        name={'fab' === prefix ? BRANDS_PREVIEW_ICON_NAME : PREVIEW_ICON_NAME}
        iconUpload={upload?.iconUpload}
        aria-hidden="true"
      />
    );
  }

  renderStylePicker() {
    const selectedLabel = `${this.labelForFamilyOrStyle(this.selectedFamily)} ${this.labelForFamilyOrStyle(this.selectedStyle)}`;

    return (
      <div class="style-picker" onKeyDown={this.onStylePickerKeyDown.bind(this)} onFocusout={this.onStylePickerFocusOut.bind(this)}>
        <button
          type="button"
          class="style-picker-toggle"
          aria-haspopup="listbox"
          aria-expanded={`${this.isStylePickerOpen}`}
          aria-label={`Icon style: ${selectedLabel}`}
          onClick={this.toggleStylePicker.bind(this)}
        >
          {this.renderStylePreview(this.selectedFamily, this.selectedStyle)}
          <span class="style-picker-label">{selectedLabel}</span>
          <span class="style-picker-caret" aria-hidden="true"></span>
        </button>
        {this.isStylePickerOpen && (
          <div class="style-picker-options" role="listbox" aria-label="Icon style">
            {this.getFamilies().map((family: string) => (
              <div
                role="group"
                class={{ 'style-family': true, 'has-multiple-styles': this.getStylesForFamily(family).length > 1 }}
                aria-label={this.labelForFamilyOrStyle(family)}
                key={family}
              >
                <div class="style-family-name" aria-hidden="true">
                  {this.labelForFamilyOrStyle(family)}
                </div>
                <div class="style-options">
                  {this.getStylesForFamily(family).map((style: string) => {
                    const isSelected = family === this.selectedFamily && style === this.selectedStyle;
                    return (
                      <button
                        type="button"
                        role="option"
                        class="style-option"
                        key={`${family}-${style}`}
                        aria-selected={`${isSelected}`}
                        tabindex={isSelected ? 0 : -1}
                        onClick={() => {
                          this.selectFamilyStyle(family, style);
                          this.closeStylePicker();
                        }}
                      >
                        {this.renderStylePreview(family, style, '2x')}
                        <span class="style-option-name">{this.labelForFamilyOrStyle(style)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  }

  shouldEmitSvgData(): boolean {
    // This override is subject to the Font Awesome plan license terms
    // at https://fontawesome.com/plans and https://fontawesome.com/support.
    // At the time of writing, only the Font Awesome official WordPress plugin is
    // permitted to embed SVGs for Pro Lite plans. If you're a developer who wants
    // your integration or plugin to be licensed to embed SVGs for Pro Lite plans, please
    // contact hello@fontawesome.com.
    const svgEmbedOverrideCallback = get(window, '__FA_SVG_EMBED__');

    let override = false;

    if (typeof svgEmbedOverrideCallback === 'function') {
      override = !!svgEmbedOverrideCallback();
    }

    return override || [...this.embedSvgPrefixes].length > 0;
  }

  emitIconChooserResult(iconDefinition: IconDefinition) {
    const { prefix, iconName } = iconDefinition;
    const iconLookup = { prefix, iconName };

    // default to the restrictive case
    let result = iconLookup;

    const embedAllowed = this.shouldEmitSvgData();

    if (embedAllowed) {
      result = iconDefinition;
    }

    const familyStyle = this.prefixToFamilyStyle[prefix];

    this.finish.emit(buildIconChooserResult(result, familyStyle));
  }

  render() {
    if (this.fatalError) {
      return (
        <div class="fa-icon-chooser">
          <div class="message-loading text-center margin-2xl">
            <h3>{this.slot('fatal-error-heading')}</h3>
            <p>{this.slot('fatal-error-detail')}</p>
          </div>
        </div>
      );
    }

    if (this.isInitialLoading) {
      return (
        <div class="fa-icon-chooser">
          <div class="message-loading text-center margin-2xl">{this.kitToken ? <h3>Fetching your Kit...</h3> : <h3>Loading...</h3>}</div>
        </div>
      );
    }

    return (
      <div class="fa-icon-chooser">
        <form id="search-form" onSubmit={this.preventDefaultFormSubmit}>
          <label htmlFor="search" class="margin-bottom-xs margin-left-xl sr-only">
            {this.pro() ? this.slot('search-field-label-pro') : this.slot('search-field-label-free')} {this.resolvedVersion()}
          </label>
          <div class="search-row">
            <div class="wrap-search with-icon-before">
              <fa-icon {...this.commonFaIconProps} stylePrefix="fas" familyStylePathSegment="solid" name="search" class="icons-search-decorative"></fa-icon>
              <input
                type="text"
                name="search"
                id="search"
                class="rounded"
                value={this.query}
                onInput={this.onSearchInputChange.bind(this)}
                placeholder={this.searchInputPlaceholder || SEARCH_FIELD_PLACEHOLDER_DEFAULT}
              ></input>
            </div>
            {this.getFamilies().length > 0 && this.renderStylePicker()}
          </div>
        </form>
        <p class="muted size-sm text-center margin-top-xs margin-bottom-xs">
          {this.pro() ? this.slot('searching-pro') : this.slot('searching-free')} {this.resolvedVersion()}
        </p>
        <div class="wrap-icon-listing margin-y-lg">
          {!this.isQuerying && !this.isLoadingShowcase && this.mayHaveIconUploads() && !this.hasIconUploads() && ['kit', 'kit-duotone'].includes(this.selectedFamily) && (
            <article class="text-center margin-2xl">
              <p class="muted size-sm">{this.slot('kit-has-no-uploaded-icons')}</p>
            </article>
          )}
          {!this.isQuerying && !this.isLoadingShowcase && this.query === '' && this.getFamilies().length > 0 && (
            <article class="text-center margin-y-2xl line-length-lg margin-auto">
              <h3 class="margin-bottom-md">{this.slot('start-view-heading')}</h3>
              <p class="margin-bottom-3xl">{this.slot('start-view-detail')}</p>
            </article>
          )}
          {this.isQuerying ? (
            <article class="message-loading text-center margin-2xl">
              <fa-icon {...this.commonFaIconProps} icon={faTire} class="message-icon fa-2x margin-top-xs fa-spin fa-fw"></fa-icon>
              <h3>{this.slot('initial-loading-view-header')}</h3>
              <p key="a" class="margin-y-md muted">
                {this.slot('initial-loading-view-detail')}
              </p>
            </article>
          ) : this.isLoadingShowcase ? (
            <article class="message-loading text-center margin-2xl">
              <h3>Loading...</h3>
            </article>
          ) : size(this.filteredIcons()) > 0 ? (
            <div class="icon-listing">
              {this.filteredIcons().map(iconLookup => {
                const iconKey = `${iconLookup.prefix}-${iconLookup.iconName}`;
                const setIconDefinition = (currentIconDefinition: IconDefinition) => {
                  if ('object' === typeof currentIconDefinition) {
                    this.iconDefinitions.set(iconKey, { ...currentIconDefinition });
                  }
                };
                return (
                  <article class="wrap-icon" key={iconKey}>
                    <button
                      class="icon subtle display-flex flex-column flex-items-center flex-content-center"
                      onClick={() => this.emitIconChooserResult(this.iconDefinitions.get(iconKey))}
                    >
                      <fa-icon
                        {...this.commonFaIconProps}
                        size="2x"
                        stylePrefix={iconLookup.prefix}
                        emitIconDefinition={setIconDefinition}
                        familyStylePathSegment={this.prefixToFamilyStylePathSegment(iconLookup.prefix)}
                        name={iconLookup.iconName}
                        iconUpload={get(iconLookup, 'iconUpload')}
                      />

                      <span class="icon-name size-sm text-truncate margin-top-lg">{`${iconLookup.iconName}`}</span>
                    </button>
                  </article>
                );
              })}
            </div>
          ) : (
            <article class="message message-noresults text-center margin-2xl">
              <span key="b">
                <fa-icon {...this.commonFaIconProps} icon={faSadTear} class="message-icon fa-2x margin-top-xs"></fa-icon>
              </span>
              <h2 class="message-title margin-top-lg">{this.slot('no-search-results-heading')}</h2>
              <p key="c" class="size-lg">
                {this.slot('no-search-results-detail')}
              </p>
              <p key="d" class="muted display-block">
                {this.pro() ? this.slot('suggest-icon-upload') : this.slot('get-fontawesome-pro')}
              </p>
            </article>
          )}
        </div>
      </div>
    );
  }
}
