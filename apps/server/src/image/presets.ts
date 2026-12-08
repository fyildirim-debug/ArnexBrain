export type ImageBackground = "auto" | "opaque" | "transparent";
export type ImageQuality = "low" | "medium" | "high";
const DEFAULT_QUALITY: ImageQuality = "high";


/**
 * Ready-made jobs: what the image is for, expressed as the art direction a
 * model needs and the frame the result has to fit.
 *
 * A logo, a favicon and a hero background are the same request only in the
 * sense that both make pixels — everything else about them differs, and
 * typing that direction out every time is what a preset removes.
 */
export type PresetGroup =
  | "general"
  | "brand"
  | "ui"
  | "product"
  | "content"
  | "social"
  | "game"
  | "character"
  | "art"
  | "print"
  | "photo"
  | "interior"
  | "event"
  | "education"
  | "food"
  | "fashion"
  | "automotive"
  | "corporate";

export type ImagePreset = {
  id: string;
  label: string;
  group: PresetGroup;
  description: string;
  placeholder: string;
  /** Wraps the user's subject in the direction this kind of image needs. */
  direction: (subject: string) => string;
  background: ImageBackground;
  quality: ImageQuality;
  /**
   * Frame the delivered file must have. The upstream picks its own aspect
   * ratio no matter which size is requested, so the result is cropped to this
   * shape here — and downscaled to it, never up.
   */
  output?: { width: number; height: number };
};

export const PRESET_GROUPS: ReadonlyArray<{ id: PresetGroup; label: string }> = [
  { id: "general", label: "General" },
  { id: "brand", label: "Brand" },
  { id: "ui", label: "UI" },
  { id: "product", label: "Product" },
  { id: "social", label: "Social" },
  { id: "content", label: "Content" },
  { id: "game", label: "Game" },
  { id: "character", label: "Character" },
  { id: "art", label: "Art Style" },
  { id: "print", label: "Print" },
  { id: "photo", label: "Photo" },
  { id: "interior", label: "Interior" },
  { id: "event", label: "Event" },
  { id: "education", label: "Education" },
  { id: "food", label: "Food" },
  { id: "fashion", label: "Fashion" },
  { id: "automotive", label: "Automotive" },
  { id: "corporate", label: "Corporate" },
];

const NO_TEXT =
  "No text, no lettering, no numbers, no watermark, no signature, no logo overlay, no UI frame, no border.";
const ONE_SUBJECT =
  "Exactly one subject in frame: no duplicates, no variant sheet, no side-by-side comparison, no turnaround.";
/** The delivered frame is cropped from the render, so edges are expendable. */
const WIDE_SAFE =
  "Compose wide: everything that matters sits inside the central horizontal band, and the top and bottom edges carry nothing important, because the delivered crop is much wider than it is tall.";
const TALL_SAFE =
  "Compose tall: everything that matters sits inside the central vertical band, and the left and right edges carry nothing important, because the delivered crop is much taller than it is wide.";
const SQUARE_SAFE =
  "Keep the subject centred with generous even margins on all four sides so a square crop never clips it.";

/**
 * What "photographic" has to mean for a model that would otherwise render an
 * illustration of the thing.
 *
 * Naming the camera, the glass and the light is what moves the result from
 * "a picture of a bottle" to "a photograph of a bottle": the model has seen
 * millions of captioned photographs and these words select for them.
 */
const PHOTOREAL =
  "Photographic realism, not illustration: captured with a full-frame camera on a fast prime lens, "
  + "true optical depth of field with a natural falloff, physically correct light transport, "
  + "accurate specular highlights and soft shadow terminators, real surface microtexture and "
  + "material response, faint lens vignetting and a trace of chromatic aberration at the edges, "
  + "fine natural sensor grain. No CGI sheen, no plastic smoothing, no over-sharpening, "
  + "no HDR halos, no illustrated or painted look.";
/** Skin that reads as skin rather than as a rendered surface. */
const REAL_SKIN =
  "Skin keeps its real texture: visible pores, fine vellus hair, natural asymmetry, subsurface "
  + "warmth where light passes through the ears and fingers, no beauty-filter smoothing, no waxy "
  + "or airbrushed complexion.";
/** Food that looks eaten rather than sprayed. */
const REAL_FOOD =
  "The food is real and edible-looking: honest crumbs, natural irregularity, condensation and "
  + "steam where they belong, sauces that pool and cling with the right viscosity, no glossy "
  + "lacquer, no perfect symmetry, no plastic prop styling.";

export const IMAGE_PRESETS: readonly ImagePreset[] = [
  // ── General ─────────────────────────────────────────────────────────
  {
    id: "free",
    label: "Free-form",
    group: "general",
    description: "Your prompt goes through as written; no direction is added.",
    placeholder: "e.g. Pine forest in morning mist, golden hour light, cinematic landscape...",
    direction: (subject) => subject,
    background: "auto",
    quality: DEFAULT_QUALITY,
  },
  {
    id: "cutout",
    label: "Cutout (transparent)",
    group: "general",
    description: "Whatever you write comes back as a transparent PNG with the background removed.",
    placeholder: "e.g. vintage desk lamp with a brass body",
    direction: (subject) => `A clean isolated studio render of: ${subject}.
Style: even shadowless lighting from several directions, true colour, sharp focus front to back, a crisp well-defined outer edge with no motion blur and no depth-of-field falloff at the silhouette.
Composition: the subject alone, centred, filling most of the frame with a small even margin, no contact shadow, no reflection, no pedestal, no ground plane.
${ONE_SUBJECT}
${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },

  // ── Brand ───────────────────────────────────────────────────────────
  {
    id: "logo",
    label: "Logo",
    group: "brand",
    description: "Clean brand mark with a vector feel that holds up when scaled.",
    placeholder: "e.g. third-wave coffee shop, mountain and cup combined",
    direction: (subject) => `Design a professional vector-style logo mark for: ${subject}.
Style: flat vector illustration, bold simplified geometry built from a few confident shapes, deliberate negative space, at most three flat colours, even line weights, no gradients, no drop shadows, no bevels, no photographic texture, no 3D perspective.
Composition: the mark alone, optically centred, generous even margins, balanced visual weight, a silhouette that still reads when filled with one colour.
It must stay legible at 32 pixels, so avoid hairline strokes, tight gaps and fine interior detail.
Presentation: the mark by itself — no mockup, no business card, no signage, no packaging, no hands, no colour swatches. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "monogram",
    label: "Monogram",
    group: "brand",
    description: "Elegant letter-based mark that looks like a seal.",
    placeholder: "e.g. letters A and Y, architecture office, fine serif feel",
    direction: (subject) => `Design a monogram mark built from the initials described: ${subject}.
Style: elegant geometric letterforms locked into one symmetrical unit, consistent stroke weight, refined negative space between letters, at most two colours, a thin enclosing circle or shield only if it strengthens the lockup, no gradients, no shadows.
Composition: the monogram centred with even margins, balanced left to right, reading as a single mark rather than separate letters.
Letters are the subject — but no tagline, no other words, no date, no watermark.
Presentation: the mark alone on a plain field, no mockup, no stationery, no wax seal, no frame.`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "emblem",
    label: "Badge / emblem",
    group: "brand",
    description: "Layered classic emblem in a circular or shield form.",
    placeholder: "e.g. handmade leather workshop, hammer and mountain silhouette",
    direction: (subject) => `Design a badge-style emblem for: ${subject}.
Style: classic emblem construction — an outer containing shape (circle, shield or hexagon), a clean inner band, and a central motif with a strong silhouette, vintage workshop feeling, two or three flat colours, screen-print look with no gradients and no gloss.
Composition: perfectly symmetrical, centred, even margin outside the containing shape, clear separation between band and motif so it survives small print.
Leave the band empty rather than filling it with lettering. ${NO_TEXT}
Presentation: the emblem alone, no mockup, no patch stitching, no fabric, no scene.`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "sticker",
    label: "Sticker",
    group: "brand",
    description: "Die-cut-ready sticker with a thick white border.",
    placeholder: "e.g. sleepy cat drinking coffee, cute drawing",
    direction: (subject) => `Create a die-cut sticker design of: ${subject}.
Style: bold vector cartoon illustration, thick outline of even weight, flat vivid colours, simple two-tone cel shading, playful exaggerated proportions, instantly readable silhouette.
Composition: one subject centred, wrapped by a uniform thick white die-cut border that follows its outline at a constant distance.
Presentation: nothing behind the sticker, no scene, no sheet of stickers, no drop shadow, no peel effect. ${NO_TEXT}`,
    background: "transparent",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "mascot",
    label: "Mascot",
    group: "brand",
    description: "Friendly mascot illustration with character, for a brand.",
    placeholder: "e.g. a fast fox courier for a delivery app",
    direction: (subject) => `Design a brand mascot character: ${subject}.
Style: friendly modern mascot illustration, rounded confident shapes, appealing proportions with a large head and simple hands, clean outline, flat colours with soft shading, expressive readable face, at most four colours.
Composition: full body, front-facing three-quarter pose, standing naturally, margin above the head and below the feet. ${SQUARE_SAFE}
${ONE_SUBJECT}
Presentation: the mascot alone, no environment, no pose sheet, no ground shadow scene. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "brand-pattern",
    label: "Brand pattern",
    group: "brand",
    description: "Corporate pattern for packaging and stationery.",
    placeholder: "e.g. coffee bean and wave motifs, cream and brown palette",
    direction: (subject) => `Create a brand identity pattern from the motifs described: ${subject}.
Style: flat vector motifs derived from a single brand idea, consistent stroke weight and scale, disciplined palette of two or three brand colours, no gradients, no shadows, no photographic texture.
Composition: motifs repeat on a regular grid with even spacing and slight rotation variety, continuing past all four edges so any crop tiles cleanly, no focal point, no vignette.
Presentation: pattern only, no mockup, no packaging, no frame. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },

  // ── UI ──────────────────────────────────────────────────────────────
  {
    id: "icon",
    label: "App icon",
    group: "ui",
    description: "Single-focus mobile app icon with a strong silhouette.",
    placeholder: "e.g. budget tracking app, wallet and chart theme",
    direction: (subject) => `Design a single mobile app icon for: ${subject}.
Style: modern iOS and Android icon language, one unmistakable focal symbol, bold simplified silhouette, flat shapes with at most a subtle depth cue, vivid limited palette, strong contrast so it survives on any wallpaper.
Composition: symbol centred with thick safe margins, balanced for a square, no detail smaller than about a twentieth of the frame.
Presentation: the icon artwork only — no rounded-corner frame, no device, no home screen, no shadow plate, no store listing. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "ui-icon",
    label: "UI icon",
    group: "ui",
    description: "Thin-line single-colour pictogram for menus.",
    placeholder: "e.g. cloud backup, up arrow and cloud",
    direction: (subject) => `Design a single line-style user-interface pictogram for: ${subject}.
Style: minimal outline icon, one uniform stroke weight, rounded caps and joins, geometric construction on an even grid, one colour, no fill, no gradient, no shadow, no perspective.
Composition: centred inside a square with padding of roughly a tenth of the frame, drawn so counters and gaps stay open.
Reduce the idea to its simplest recognisable form; drop any detail that would close up at 24 pixels. ${NO_TEXT}`,
    background: "transparent",
    quality: "medium",
    output: { width: 512, height: 512 },
  },
  {
    id: "favicon",
    label: "Favicon",
    group: "ui",
    description: "Tiny single-idea mark that stays legible at 16 pixels.",
    placeholder: "e.g. bold geometric mark derived from the letter F",
    direction: (subject) => `Design a favicon mark for: ${subject}.
Style: extreme simplification to a single idea, heavy geometric forms, maximum contrast, at most two colours, no fine detail, no thin lines, no gradients, no inner shadow.
Composition: the mark centred, filling the frame confidently with a small even margin.
It must stay recognisable at 16 pixels — if a detail would vanish at that size, remove it rather than shrink it. ${NO_TEXT}`,
    background: "transparent",
    quality: "medium",
    output: { width: 512, height: 512 },
  },
  {
    id: "hero",
    label: "Web hero",
    group: "ui",
    description: "Wide site entry image that leaves room for the headline.",
    placeholder: "e.g. cloud infrastructure theme, dark blue tones, abstract network structure",
    direction: (subject) => `Create a website hero background image about: ${subject}.
Composition: cinematic framing with a calm low-contrast region across the centre where a headline will sit, interest pushed to the left and right thirds, clear depth, no subject awkwardly cut. ${WIDE_SAFE}
Style: premium modern web aesthetic, one coherent lighting direction, restrained grading, smooth gradient falloff, either photographic realism or a clean 3D render — commit to one.
Presentation: no headline mockup, no browser chrome, no device frames, no UI cards, no cursor. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1920, height: 1080 },
  },
  {
    id: "banner",
    label: "Banner",
    group: "ui",
    description: "Wide, low strip with the right side left empty for text.",
    placeholder: "e.g. summer sale theme, orange gradient, tropical leaves",
    direction: (subject) => `Create a wide website banner image about: ${subject}.
Composition: long horizontal strip, subject matter across the left half, the right third calm and low-contrast for overlaid text, strong horizontal flow. ${WIDE_SAFE}
Style: clean modern graphic treatment, confident colour blocking, even lighting, minimal noise.
Presentation: no buttons, no UI, no borders, no logos. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1600, height: 400 },
  },
  {
    id: "og-image",
    label: "Share card",
    group: "ui",
    description: "1200×630 image that shows under a link on social media.",
    placeholder: "e.g. cover for an AI blog post, purple and black abstract form",
    direction: (subject) => `Create a social sharing card image about: ${subject}.
Composition: one clear focal idea that still reads as a small thumbnail, calm margin around the centre for an overlaid title, nothing important within the outer tenth. ${WIDE_SAFE}
Style: high contrast, bold simple shapes, limited palette, crisp edges that survive heavy compression, no fine texture.
Presentation: no headline, no logo, no browser or app chrome. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1200, height: 630 },
  },
  {
    id: "section-bg",
    label: "Section background",
    group: "ui",
    description: "Calm, low-contrast backdrop for text to sit on.",
    placeholder: "e.g. soft purple-blue gradient, forms with a subtle glass effect",
    direction: (subject) => `Create a calm background image for a website section about: ${subject}.
Composition: even low-contrast field with no focal point, gentle large-scale forms drifting across the frame, nothing sharp or busy, so body text stays readable anywhere on top. ${WIDE_SAFE}
Style: soft gradients, wide smooth transitions, muted palette, subtle grain at most, no hard edges, no vignette.
Presentation: no icons, no UI, no objects with recognisable outlines. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1920, height: 1080 },
  },
  {
    id: "empty-state",
    label: "Empty state illustration",
    group: "ui",
    description: "Simple illustration for \"nothing here yet\" screens.",
    placeholder: "e.g. empty inbox, a paper plane flying out",
    direction: (subject) => `Create an empty-state illustration for an app screen: ${subject}.
Style: light friendly vector illustration, simple rounded shapes, thin consistent outlines, one accent colour plus neutrals, lots of breathing room, optimistic rather than sad.
Composition: a single small scene centred with wide empty margins. ${SQUARE_SAFE}
Presentation: illustration alone, no UI mockup, no buttons, no phone frame, no shadow plate. ${NO_TEXT}`,
    background: "transparent",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "onboarding",
    label: "Onboarding illustration",
    group: "ui",
    description: "Explanatory illustration for app onboarding steps.",
    placeholder: "e.g. paying by card step, phone and confirmation mark",
    direction: (subject) => `Create an onboarding illustration explaining: ${subject}.
Style: clear instructional vector illustration, friendly rounded forms, one accent colour plus two neutrals, flat shading, simple depth cues, nothing decorative competing with the idea.
Composition: the action shown by one obvious focal element, supporting elements smaller and lighter, centred with wide margins. ${SQUARE_SAFE}
Presentation: no text, no arrows with labels, no UI chrome, no device bezel. ${NO_TEXT}`,
    background: "transparent",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "avatar",
    label: "Avatar",
    group: "ui",
    description: "Profile image whose face survives a round crop.",
    placeholder: "e.g. young developer with glasses, warm light, plain background",
    direction: (subject) => `Create a profile avatar of: ${subject}.
Composition: head-and-shoulders framing, subject centred and facing the camera, even margins, framed so a circular crop never cuts the face, the top of the head or the chin.
Style: soft studio lighting with a gentle key from one side, blurred simple background, natural skin tones, high detail in the eyes, no heavy vignette, no wide-angle distortion.
${ONE_SUBJECT}
Presentation: no props, no border, no company badge. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 512, height: 512 },
  },

  // ── Product ─────────────────────────────────────────────────────────
  {
    id: "product",
    label: "Product shot",
    group: "product",
    description: "E-commerce-ready studio photo on a clean background.",
    placeholder: "e.g. matte black thermos, brushed steel lid",
    direction: (subject) => `Create a professional e-commerce product photograph of: ${subject}.
Style: studio product photography, large soft key with gentle fill and a subtle rim, controlled speculars, true-to-life colour, sharp focus across the product, clean soft contact shadow, no studio reflections.
Composition: product centred, filling roughly eighty percent of the frame, straight-on or a slight three-quarter angle, seamless backdrop. ${SQUARE_SAFE}
Presentation: no props, no models, no packaging clutter, no price tag. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "product-lifestyle",
    label: "Product lifestyle",
    group: "product",
    description: "Warm scene showing the product in a real setting.",
    placeholder: "e.g. ceramic mug in window light in a morning kitchen",
    direction: (subject) => `Create a lifestyle product photograph featuring: ${subject}.
Style: natural window light with soft directional falloff, warm believable colour, shallow depth of field keeping the product sharp while the setting falls away, authentic lived-in styling.
Composition: the product is unmistakably the subject and holds the centre of attention, props few and secondary, comfortable breathing room. ${SQUARE_SAFE}
Presentation: no brand logos other than the product, no faces in focus. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "flat-lay",
    label: "Flat lay",
    group: "product",
    description: "Top-down shot, tidy arrangement, even light.",
    placeholder: "e.g. coffee brewing set, grinder, filter and scale",
    direction: (subject) => `Create a top-down flat lay photograph of: ${subject}.
Style: perfectly perpendicular overhead camera, soft even diffused light with only faint shadows, matte surface beneath, calm cohesive palette, crisp focus across the plane.
Composition: objects arranged on an even rhythm with consistent spacing and margins, deliberate empty space between groups. ${SQUARE_SAFE}
Presentation: no hands, no clutter, no harsh directional shadow. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "packaging",
    label: "Packaging",
    group: "product",
    description: "Packaging design as a box, pouch or bottle.",
    placeholder: "e.g. kraft pouch for organic nuts, minimal pattern",
    direction: (subject) => `Create a packaging design render for: ${subject}.
Style: clean product render on a seamless surface, believable material behaviour — matte kraft, soft-touch board, foil or frosted glass as appropriate — soft studio lighting with a gentle rim, subtle contact shadow.
Composition: one package centred, straight-on or slight three-quarter, filling most of the frame. ${SQUARE_SAFE}
Presentation: the package alone, no props, no hands, no shelf, and leave label areas as blank colour fields. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "cosmetics",
    label: "Cosmetics",
    group: "product",
    description: "Beauty shot that makes glass, cream and metallic surfaces gleam.",
    placeholder: "e.g. serum bottle with a glass dropper, peach tones",
    direction: (subject) => `Create a beauty product photograph of: ${subject}.
Style: glossy editorial beauty lighting, long soft speculars down glass and metal edges, immaculate surfaces, gentle gradient backdrop, subtle colour cast that flatters the product, high micro-contrast on caps and droppers.
Composition: single hero bottle or jar centred and upright, slight elevation, minimal geometric plinth at most, generous margins. ${SQUARE_SAFE}
Presentation: no spills, no hands, no flowers unless asked, and leave label areas blank. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "jewelry",
    label: "Jewellery",
    group: "product",
    description: "Close-up that brings out the shine of stone and metal.",
    placeholder: "e.g. diamond solitaire ring, white gold prongs",
    direction: (subject) => `Create a jewellery photograph of: ${subject}.
Style: macro clarity with crisp faceted sparkle, controlled reflections shaped by large soft sources, deep blacks in the metal, no blown highlights, colour-true gemstones, dust-free surfaces.
Composition: the piece centred and slightly angled to catch light in the stones, filling most of the frame, dark or neutral gradient backdrop, subtle reflection beneath. ${SQUARE_SAFE}
Presentation: no hands, no busts, no fabric clutter, no certificate. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "beverage",
    label: "Beverage",
    group: "product",
    description: "Drink shot with condensation, ice and splash detail.",
    placeholder: "e.g. iced lemonade, mint leaf, sweating glass",
    direction: (subject) => `Create a beverage photograph of: ${subject}.
Style: backlit glass with a bright rim, condensation beads holding light, ice reading as translucent rather than white, crisp frozen motion in any splash, saturated but natural colour, dark or gradient background for separation.
Composition: glass or bottle centred and upright at eye level or slightly above, garnish minimal, generous headroom. ${SQUARE_SAFE}
Presentation: no hands, no straws unless asked, no messy drips on the surface. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "food",
    label: "Food",
    group: "product",
    description: "Appetising food photo in natural light.",
    placeholder: "e.g. sourdough fresh from the oven, sliced",
    direction: (subject) => `Create an appetising food photograph of: ${subject}.
Style: soft directional daylight from the side or behind to bring out texture and steam, natural saturated colour, shallow depth of field, glistening highlights where the food is moist, honest imperfection rather than plastic perfection.
Composition: forty-five degree or overhead angle to suit the dish, plate or board centred, garnish and crumbs used sparingly, calm surface. ${SQUARE_SAFE}
Presentation: no hands, no cutlery clutter, no menu card. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "furniture",
    label: "Furniture",
    group: "product",
    description: "Furniture shot for a catalogue that shows size and material.",
    placeholder: "e.g. bouclé single armchair, walnut legs",
    direction: (subject) => `Create a furniture catalogue photograph of: ${subject}.
Style: soft broad light that describes form without hotspots, accurate fabric and wood texture, true colour, sharp throughout, gentle contact shadow anchoring the piece, neutral seamless backdrop.
Composition: three-quarter angle at seated eye level so proportions read honestly, the whole piece inside the frame with even margins, no perspective distortion. ${SQUARE_SAFE}
Presentation: no room scene, no plants, no people, no cushions beyond what belongs to the piece. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "macro",
    label: "Macro detail",
    group: "product",
    description: "Extreme close-up that brings out material texture.",
    placeholder: "e.g. fibre detail of a woven fabric, warm grey tones",
    direction: (subject) => `Create an extreme close-up macro photograph of: ${subject}.
Style: macro lens rendering, razor-sharp focus on the plane of interest with fast natural falloff, raking light revealing surface texture, fine material detail, restrained colour.
Composition: the surface fills the frame, no recognisable whole object, no horizon, texture continuing past all edges. ${SQUARE_SAFE}
Presentation: no props, no scale reference. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },

  // ── Social ──────────────────────────────────────────────────────────
  {
    id: "social-square",
    label: "Social post",
    group: "social",
    description: "Square social media image made to sit in a feed.",
    placeholder: "e.g. new season sale, pastel colours, geometric shapes",
    direction: (subject) => `Create a square social media post image about: ${subject}.
Composition: one clear focal idea, balanced square layout, calm lower third where a caption could sit, comfortable margins. ${SQUARE_SAFE}
Style: contemporary social aesthetic, confident palette, clean shapes, moderate contrast, nothing visually noisy, no clip-art feeling.
Presentation: no hashtags, no profile avatars, no UI overlays, no logos. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1080, height: 1080 },
  },
  {
    id: "story",
    label: "Vertical story",
    group: "social",
    description: "9:16 vertical image that fills a phone screen.",
    placeholder: "e.g. morning run theme, city skyline, orange sky",
    direction: (subject) => `Create a vertical full-screen story image about: ${subject}.
Composition: tall portrait framing, subject in the upper middle where the eye lands, lower third calm for captions and buttons, nothing important in the outer margins. ${TALL_SAFE}
Style: immersive and atmospheric, strong depth, coherent colour grade, gentle vignette to hold attention centred.
Presentation: no stickers, no UI, no progress bars, no logos. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1080, height: 1920 },
  },
  {
    id: "video-thumb",
    label: "Video thumbnail",
    group: "social",
    description: "High-contrast thumbnail that grabs attention even when small.",
    placeholder: "e.g. video about repairing an old computer, dramatic light",
    direction: (subject) => `Create a video thumbnail image about: ${subject}.
Composition: one bold focal subject filling much of the frame, strong separation from the background, a clear empty area on one side for a title added later. ${WIDE_SAFE}
Style: punchy high-contrast lighting, saturated controlled colour, subtle rim light, uncluttered background, exaggerated clarity so it reads at thumbnail size.
Presentation: no arrows, no circles, no emoji, no play button, no logos. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1280, height: 720 },
  },
  {
    id: "profile-cover",
    label: "Cover image",
    group: "social",
    description: "Very wide strip for a profile cover, with the middle left clear.",
    placeholder: "e.g. minimal mountain silhouette, midnight blue tones",
    direction: (subject) => `Create a profile cover banner about: ${subject}.
Composition: very wide shallow strip, the centre kept calm because a profile picture and name will overlap it, interest spread symmetrically to left and right, nothing important near any edge. ${WIDE_SAFE}
Style: simple graphic or atmospheric treatment, low visual noise, harmonious palette, soft transitions.
Presentation: no text, no avatars, no UI, no logos. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1500, height: 500 },
  },
  {
    id: "ad-creative",
    label: "Ad image",
    group: "social",
    description: "Eye-catching image that puts the product forward for a campaign.",
    placeholder: "e.g. wireless headphones campaign, vivid blue background",
    direction: (subject) => `Create an advertising creative featuring: ${subject}.
Composition: the product or offer as an unmissable hero occupying the centre, a clean colour field behind it, deliberate empty space on one side for a claim to be added later. ${SQUARE_SAFE}
Style: bright commercial lighting, bold saturated background colour, crisp product edges, gentle shadow anchoring it, energetic but uncluttered.
Presentation: no text, no price badges, no starbursts, no logos, no hands. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1080, height: 1080 },
  },
  {
    id: "podcast-cover",
    label: "Podcast cover",
    group: "social",
    description: "Square cover with strong graphics that read even at small size.",
    placeholder: "e.g. tech talk show, microphone and circuit motif",
    direction: (subject) => `Create podcast cover artwork about: ${subject}.
Composition: one central bold symbol or portrait occupying most of the square, thick margins, strong figure-ground separation, readable at 100 pixels. ${SQUARE_SAFE}
Style: graphic and confident, limited high-contrast palette, flat or lightly textured treatment, no fine detail, no busy background.
Presentation: no show title, no episode number, no microphone icon unless asked, no platform badges. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },

  // ── Content ─────────────────────────────────────────────────────────
  {
    id: "illustration",
    label: "Editorial illustration",
    group: "content",
    description: "Illustration that explains a concept for blogs and articles.",
    placeholder: "e.g. the loneliness of remote work, warm colours",
    direction: (subject) => `Create an editorial illustration about: ${subject}.
Style: modern editorial illustration, one clear visual metaphor rather than a literal scene, confident simplified shapes, textured flat colour, three or four colours plus neutrals, deliberate empty space, subtle grain.
Composition: single idea centred, balanced negative space, calm supporting background. ${SQUARE_SAFE}
Presentation: no speech bubbles, no captions, no logo. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "blog-cover",
    label: "Blog cover",
    group: "content",
    description: "Wide cover that conveys the article's topic at a glance.",
    placeholder: "e.g. microservice architecture, connected blocks",
    direction: (subject) => `Create a blog article cover image about: ${subject}.
Composition: one strong central concept, wide framing with calm areas on both sides, clear hierarchy. ${WIDE_SAFE}
Style: contemporary editorial look, coherent limited palette, confident lighting or flat graphic treatment, enough contrast to work as a small card in a feed.
Presentation: no title, no author photo, no device mockup. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "presentation-bg",
    label: "Presentation background",
    group: "content",
    description: "Plain, wide backdrop to put behind slides.",
    placeholder: "e.g. dark navy background, thin lines of light",
    direction: (subject) => `Create a presentation slide background about: ${subject}.
Composition: wide 16:9 field with a large calm area across the middle and left where slide content will sit, any visual interest confined to one corner or edge, no focal point competing with text. ${WIDE_SAFE}
Style: restrained and professional, smooth gradients or soft geometry, low contrast, muted palette, no busy detail, no photographic clutter.
Presentation: no text, no charts, no logos, no slide furniture. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1920, height: 1080 },
  },
  {
    id: "pattern",
    label: "Pattern",
    group: "content",
    description: "Evenly distributed background pattern that can be cropped anywhere.",
    placeholder: "e.g. fine-line leaf motifs, olive green and cream",
    direction: (subject) => `Create a repeating decorative pattern of: ${subject}.
Composition: motifs distributed evenly at a consistent scale, spacing regular, motifs continuing past all four edges so any crop reads as the same pattern, no focal point, no vignette, no framing device.
Style: flat graphic treatment, harmonious limited palette, even contrast so text stays readable on top, no drop shadows, no 3D.
Presentation: pattern only. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "texture",
    label: "Texture",
    group: "content",
    description: "Surface material texture, used as an overlay.",
    placeholder: "e.g. weathered concrete surface, fine cracks",
    direction: (subject) => `Create a flat surface texture of: ${subject}.
Composition: the surface fills the frame, photographed perpendicular, uniform scale, no object, no horizon, no focal point, texture continuing past every edge.
Style: even diffuse lighting with no hotspot and no cast shadow, neutral colour balance, authentic material detail, consistent grain density corner to corner.
Presentation: no props, no border, no vignette. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "abstract-3d",
    label: "Abstract 3D",
    group: "content",
    description: "Soft abstract 3D form for presentations and backgrounds.",
    placeholder: "e.g. fluid glass shapes, blue-pink transition",
    direction: (subject) => `Create an abstract 3D render of: ${subject}.
Style: clean modern render, soft studio lighting from large area lights, believable materials — frosted glass, matte plastic, brushed metal, liquid chrome — smooth gradients, gentle ambient occlusion, subtle depth of field.
Composition: one flowing arrangement of forms, centred, calm empty space around it, no ground plane, no horizon. ${SQUARE_SAFE}
Presentation: no recognisable objects, no scene, no logos. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "gradient",
    label: "Gradient",
    group: "content",
    description: "Completely plain backdrop with a soft colour transition.",
    placeholder: "e.g. deep purple to orange, soft transition",
    direction: (subject) => `Create a smooth gradient field described as: ${subject}.
Composition: colour flowing edge to edge with no shapes, no objects and no focal point, transitions wide and even, no banding, no vignette, no visible light source.
Style: soft mesh gradient blending, harmonious hues, gentle grain to avoid banding, nothing sharp anywhere in frame.
Presentation: colour only. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1920, height: 1080 },
  },

  // ── Game ────────────────────────────────────────────────────────────
  {
    id: "game-item",
    label: "Game item",
    group: "game",
    description: "Single stylised game asset that sits in an inventory.",
    placeholder: "e.g. elven dagger infused with ice magic, hilt with a blue stone",
    direction: (subject) => `Create a game inventory item asset: ${subject}.
Style: stylised three-quarter top-down RPG item art, hand-painted fantasy aesthetic, crisp readable silhouette, convincing material definition for metal, wood, leather and gems, rim light plus soft ambient occlusion, saturated harmonious palette, magical glow only if the item implies one.
Composition: exactly one item, centred, angled so its shape reads instantly. ${SQUARE_SAFE}
Presentation: no ground plane, no environment, no inventory grid, no rarity frame, no stat panel. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "game-character",
    label: "Game character",
    group: "game",
    description: "Full-body character image suited to a concept sheet.",
    placeholder: "e.g. desert nomad archer, sand-coloured cloak, bone trinkets",
    direction: (subject) => `Create a full-body game character illustration: ${subject}.
Style: stylised concept art, silhouette readable at a glance, coherent costume design with believable materials and sensible wear, dramatic but even key light, painterly rendering, palette that supports the character's role.
Composition: single character in a neutral confident pose, full body inside the frame with margin above the head and below the feet, facing slightly off-axis. ${SQUARE_SAFE}
${ONE_SUBJECT}
Presentation: no environment, no ground shadow scene, no turnaround. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "game-environment",
    label: "Game environment",
    group: "game",
    description: "Wide environment concept that sets the atmosphere.",
    placeholder: "e.g. abandoned underwater station, algae and blue light",
    direction: (subject) => `Create a game environment concept painting: ${subject}.
Composition: wide establishing shot with clear foreground, midground and background layers, focal point roughly a third in from one side, recognisable elements giving scale, believable navigable space. ${WIDE_SAFE}
Style: atmospheric perspective with haze building into the distance, one dominant motivated light source, painterly detail loosening with depth, cohesive limited palette.
Presentation: no characters in the foreground, no UI, no map markers. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1920, height: 1080 },
  },
  {
    id: "game-icon",
    label: "Game icon",
    group: "game",
    description: "Bright, readable symbol for ability and spell icons.",
    placeholder: "e.g. fireball ability, orange spiral of flame",
    direction: (subject) => `Create a game skill icon for: ${subject}.
Style: hand-painted game UI icon, bold central symbol with a heavy readable silhouette, strong inner glow and rim light, deep contrasting background wash inside the icon area, saturated palette, chunky forms with no fine filigree.
Composition: symbol centred, filling most of the square with a small even margin, symmetrical weight. ${SQUARE_SAFE}
Presentation: no frame, no border, no cooldown overlay, no keybind, no tooltip. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 512, height: 512 },
  },
  {
    id: "pixel-art",
    label: "Pixel art",
    group: "game",
    description: "Retro asset with a limited palette and crisp pixels.",
    placeholder: "e.g. side view of a potion bottle, purple liquid",
    direction: (subject) => `Create pixel art of: ${subject}.
Style: clean pixel art on a visible consistent grid, hard-edged pixels with no anti-aliasing and no blur, palette of at most sixteen colours, deliberate dithering only where it helps shading, crisp one-pixel outline.
Composition: single subject centred with even margins, aligned to the pixel grid, no perspective drift. ${SQUARE_SAFE}
Presentation: no scaling artefacts, no soft shadow, no gradient fills, no sprite sheet, no grid overlay. ${NO_TEXT}`,
    background: "transparent",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "card-art",
    label: "Card art",
    group: "game",
    description: "Vertical illustration that fits inside a card game frame.",
    placeholder: "e.g. shaman summoning a storm, haze and dust",
    direction: (subject) => `Create trading card illustration art of: ${subject}.
Composition: portrait framing, subject occupying the upper two-thirds where a card window would show it, lower third simpler and darker so a text box could sit over it, dynamic but centred pose. ${TALL_SAFE}
Style: rich fantasy illustration, dramatic rim and key lighting, strong value contrast between subject and background, energetic brushwork, deep coherent palette.
Presentation: artwork only — no card frame, no border, no mana symbols, no stat boxes. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1400 },
  },
  {
    id: "game-tileset",
    label: "Ground tile",
    group: "game",
    description: "Seamless game floor that tiles side by side.",
    placeholder: "e.g. mossy stone floor, dark dungeon",
    direction: (subject) => `Create a seamless game floor tile of: ${subject}.
Composition: top-down orthographic view, texture filling the frame evenly, detail distributed so no corner draws the eye, edges designed to continue into a neighbouring copy without a visible seam, no focal object.
Style: stylised hand-painted game texture, even ambient lighting with no directional shadow, consistent scale, readable material.
Presentation: no props, no characters, no grid lines, no border. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },

  // ── Character ───────────────────────────────────────────────────────
  {
    id: "character-portrait",
    label: "Character portrait",
    group: "character",
    description: "Illustrated portrait that brings out the facial expression.",
    placeholder: "e.g. old lighthouse keeper, beard blowing in the wind",
    direction: (subject) => `Create an illustrated character portrait of: ${subject}.
Style: painterly digital illustration, confident brush economy, warm key light with cool bounce, believable anatomy, character told through expression and wear rather than props.
Composition: head and shoulders, three-quarter angle, eyes on the upper third line, calm background with a soft value shift behind the head. ${SQUARE_SAFE}
${ONE_SUBJECT}
Presentation: no text, no border, no signature. `,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "anime",
    label: "Anime",
    group: "character",
    description: "Clean-lined character image in an anime aesthetic.",
    placeholder: "e.g. girl swordmaster in a school uniform, evening light",
    direction: (subject) => `Create an anime-style illustration of: ${subject}.
Style: clean confident linework of varying weight, cel shading with two tones plus a highlight, large expressive eyes, simplified but consistent anatomy, vivid harmonious palette, subtle background bokeh or gradient.
Composition: upper body or full figure, dynamic but readable pose, character centred with comfortable margins. ${SQUARE_SAFE}
${ONE_SUBJECT}
Presentation: no speech bubbles, no manga panels, no text, no watermark.`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "chibi",
    label: "Chibi",
    group: "character",
    description: "Cute mini character with a big head.",
    placeholder: "e.g. small panda in an explorer costume",
    direction: (subject) => `Create a chibi-style character of: ${subject}.
Style: exaggerated two-head-tall proportions, oversized head and eyes, tiny simplified hands and feet, thick clean outline, flat bright colours with one soft shadow tone, cute and friendly expression.
Composition: full body, front-facing, standing or waving, centred with even margins. ${SQUARE_SAFE}
${ONE_SUBJECT}
Presentation: no background scene, no ground shadow, no text. ${NO_TEXT}`,
    background: "transparent",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "comic-panel",
    label: "Comic panel",
    group: "character",
    description: "Dramatic comic book scene in a single panel.",
    placeholder: "e.g. detective pushing a door open in the rain",
    direction: (subject) => `Create a single comic book panel of: ${subject}.
Style: bold ink linework with heavy spot blacks, halftone or flat colour fills, dramatic angle, strong shadow shapes, limited palette with one accent colour driving the mood.
Composition: one decisive moment, clear staging with a foreground and a background plane, camera angle chosen for drama, subject reading instantly. ${SQUARE_SAFE}
Presentation: no speech bubbles, no captions, no sound effects, no panel gutters or borders. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "character-3d",
    label: "3D character",
    group: "character",
    description: "Character with a stylised 3D render feel.",
    placeholder: "e.g. astronaut cat, round-edged helmet",
    direction: (subject) => `Create a stylised 3D character render of: ${subject}.
Style: modern animated-feature look, soft rounded forms, subsurface warmth in skin, clean material separation, three-point studio lighting with a soft key and gentle rim, mild ambient occlusion, no harsh speculars.
Composition: full body or bust, three-quarter view, centred with even margins, neutral pose that shows the design. ${SQUARE_SAFE}
${ONE_SUBJECT}
Presentation: no environment, no ground plane, no turntable, no text. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "silhouette",
    label: "Silhouette",
    group: "character",
    description: "Single-colour silhouette; a clear form for icons and print.",
    placeholder: "e.g. running deer, side view",
    direction: (subject) => `Create a solid silhouette of: ${subject}.
Style: one flat colour filling the entire form with no interior detail, no gradient, no outline, edges clean and deliberate, the pose chosen so the shape alone identifies the subject.
Composition: side or three-quarter profile, centred with even margins, form complete and uncropped. ${SQUARE_SAFE}
Presentation: nothing but the silhouette — no ground line, no shadow, no scene. ${NO_TEXT}`,
    background: "transparent",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },

  // ── Art style ───────────────────────────────────────────────────────
  {
    id: "oil-painting",
    label: "Oil painting",
    group: "art",
    description: "Thick brush strokes and a classic canvas feel.",
    placeholder: "e.g. stormy sea and a fishing boat",
    direction: (subject) => `Create an oil painting of: ${subject}.
Style: visible impasto brushwork with directional strokes, canvas weave showing through thin passages, layered glazes, warm underpainting influencing the shadows, classical chiaroscuro lighting, restrained earthy palette.
Composition: painterly arrangement with a clear focal area, softened edges away from the focus. ${SQUARE_SAFE}
Presentation: no frame, no easel, no signature, no gallery wall. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "watercolour",
    label: "Watercolour",
    group: "art",
    description: "Flowing washes, paper texture, light tones.",
    placeholder: "e.g. flower stall at a morning market",
    direction: (subject) => `Create a watercolour painting of: ${subject}.
Style: transparent washes with visible pigment granulation, soft blooms where colours meet, white of the paper left as highlights, loose confident edges that break away at the margins, cold-press paper texture, light airy palette.
Composition: subject centred with washes fading towards the edges rather than filling the frame. ${SQUARE_SAFE}
Presentation: no frame, no masking tape edges, no signature. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "ink-sketch",
    label: "Ink sketch",
    group: "art",
    description: "Black ink drawing using hatching.",
    placeholder: "e.g. street in an old harbour town",
    direction: (subject) => `Create a black ink drawing of: ${subject}.
Style: pen and ink hatching and cross-hatching for all value, no grey wash, confident varied line weight, dense hatching in shadow and clean paper in light, slight hand-drawn irregularity.
Composition: clear focal subject, hatching density guiding the eye, plenty of untouched paper. ${SQUARE_SAFE}
Presentation: white paper background, no frame, no signature, no colour. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "pencil",
    label: "Charcoal",
    group: "art",
    description: "Soft-toned pencil study.",
    placeholder: "e.g. detailed study of an old hand",
    direction: (subject) => `Create a graphite pencil drawing of: ${subject}.
Style: soft blended tonal shading with visible pencil grain, full value range from bright paper to deep graphite sheen, subtle construction lines left in places, delicate edge control, paper tooth visible in mid-tones.
Composition: single subject studied closely, background left as bare paper. ${SQUARE_SAFE}
Presentation: monochrome only, no colour, no frame, no signature. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "low-poly",
    label: "Low poly",
    group: "art",
    description: "Plain 3D style made of triangular faces.",
    placeholder: "e.g. snowy mountain and pine trees",
    direction: (subject) => `Create a low poly 3D illustration of: ${subject}.
Style: faceted geometry with clearly visible flat triangles, each face a single flat colour, hard shading transitions between facets, no smooth normals, no texture maps, clean pastel or vivid palette.
Composition: subject centred in a simple faceted setting, isometric or slight three-quarter view, calm gradient background. ${SQUARE_SAFE}
Presentation: no wireframe overlay, no grid, no text. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "isometric",
    label: "Isometric",
    group: "art",
    description: "Equal-angle scene that looks like a miniature model.",
    placeholder: "e.g. cross-section of a small coffee shop",
    direction: (subject) => `Create an isometric illustration of: ${subject}.
Style: true isometric projection with parallel edges and no vanishing point, clean vector shading with two tones per surface, consistent light from one corner, tidy palette, crisp edges.
Composition: a single compact diorama-like scene centred on the canvas with even margins, everything built on the same isometric grid. ${SQUARE_SAFE}
Presentation: no perspective distortion, no ground shadow scene, no text, no UI. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "art-deco",
    label: "Art deco",
    group: "art",
    description: "Symmetrical 1920s graphic language with gold lines.",
    placeholder: "e.g. skyscraper and sunburst motif",
    direction: (subject) => `Create an art deco composition of: ${subject}.
Style: strict symmetry, stepped geometric forms, sunburst and fan motifs, fine metallic gold linework against deep flat colour, elegant stylisation rather than realism, no gradients beyond simple two-tone.
Composition: centred and mirrored, framed by repeating geometric borders built into the artwork. ${SQUARE_SAFE}
Presentation: no lettering, no signage, no photographic texture. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "bauhaus",
    label: "Bauhaus",
    group: "art",
    description: "Basic geometric forms and primary colours.",
    placeholder: "e.g. abstract composition for a music festival",
    direction: (subject) => `Create a Bauhaus-style graphic composition about: ${subject}.
Style: primary geometry only — circles, triangles, rectangles and arcs — flat primary red, blue and yellow with black and off-white, no gradients, no texture, no perspective, confident asymmetric balance.
Composition: shapes arranged with deliberate tension and generous empty space, grid discipline underneath the asymmetry. ${SQUARE_SAFE}
Presentation: no lettering, no logos, no photographic elements. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "retrowave",
    label: "Retrowave",
    group: "art",
    description: "Neon grid, purple-pink sky, 80s aesthetic.",
    placeholder: "e.g. sports car on a desert road, sunset",
    direction: (subject) => `Create a retrowave scene of: ${subject}.
Style: 1980s synthwave aesthetic, magenta-to-cyan gradient sky, low neon horizon sun with scanline bands, glowing perspective grid on the ground, chrome highlights, atmospheric haze, heavy neon bloom.
Composition: strong central one-point perspective with the horizon low, subject silhouetted against the glow. ${WIDE_SAFE}
Presentation: no text, no logos, no VHS overlay text. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "stained-glass",
    label: "Stained glass",
    group: "art",
    description: "Coloured glass panel with leaded lines that lets light through.",
    placeholder: "e.g. flying crane and flower motifs",
    direction: (subject) => `Create a stained glass panel design of: ${subject}.
Style: bold black leading lines of even thickness separating every colour field, luminous saturated glass with subtle internal texture and light transmission, simplified shapes with no shading gradients, symmetry where the subject allows.
Composition: the panel fills the frame, motifs organised into clear glass sections, a simple repeating border built from small panes. ${SQUARE_SAFE}
Presentation: no window frame, no wall, no room, no text. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },

  // ── Print ───────────────────────────────────────────────────────────
  {
    id: "poster",
    label: "Poster",
    group: "print",
    description: "Vertical poster with a strong composition, made to hang on a wall.",
    placeholder: "e.g. retro travel poster themed on mountain climbing",
    direction: (subject) => `Create a poster artwork about: ${subject}.
Composition: portrait format with a bold central composition, strong figure-to-ground separation, a calm band in the bottom third where a title would be set later, generous margins for trimming. ${TALL_SAFE}
Style: graphic poster language — flat confident shapes, screen-printed palette of three to five colours, visible print texture, simplified light and shadow, no photographic detail.
Presentation: no title, no date, no venue, no logos. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1200, height: 1600 },
  },
  {
    id: "book-cover",
    label: "Book cover",
    group: "print",
    description: "Single-idea vertical cover image that makes people pick it off the shelf.",
    placeholder: "e.g. psychological thriller novel, foggy forest road",
    direction: (subject) => `Create book cover artwork for: ${subject}.
Composition: portrait format, one arresting central image carrying the mood, calm space in the upper third for a title and the lower fifth for an author name, silhouette readable as a thumbnail. ${TALL_SAFE}
Style: genre-appropriate mood, restrained palette, deliberate shadow and negative space, photographic realism or stylised illustration — commit to one.
Presentation: artwork only — no title, no author name, no publisher logo, no spine, no book mockup, no hands. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1200, height: 1800 },
  },
  {
    id: "tshirt",
    label: "T-shirt print",
    group: "print",
    description: "Cut-out single-piece graphic to be printed on fabric.",
    placeholder: "e.g. wave and sun combined, retro surf graphic",
    direction: (subject) => `Create a t-shirt print graphic of: ${subject}.
Style: bold screen-print aesthetic, flat spot colours limited to four, heavy confident linework, simplified shapes with no gradients and no photographic texture, slight vintage distress at most, high contrast readable across a room.
Composition: one self-contained graphic centred with even margins, balanced silhouette, nothing running off the edges. ${SQUARE_SAFE}
Presentation: the graphic alone — no shirt, no mockup, no fabric, no hanger, no model. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "postcard",
    label: "Postcard",
    group: "print",
    description: "Horizontal, nostalgic travel postcard image.",
    placeholder: "e.g. Aegean seaside town, white houses and bougainvillea",
    direction: (subject) => `Create postcard artwork of: ${subject}.
Composition: landscape format, one inviting scene with a clear focal landmark, calm sky area where a greeting might be set, edges kept simple. ${WIDE_SAFE}
Style: warm nostalgic travel-poster treatment, slightly faded print palette, simplified shapes with textured flat colour, gentle grain, sunny even light.
Presentation: no lettering, no stamps, no postmarks, no borders. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1500, height: 1000 },
  },
  {
    id: "label",
    label: "Label",
    group: "print",
    description: "Framed design for bottle and jar labels.",
    placeholder: "e.g. homemade jam label, strawberry motif",
    direction: (subject) => `Create a product label design for: ${subject}.
Style: crisp print-ready artwork, decorative border or frame containing a central illustrated motif, two or three flat colours, fine engraved linework, no gradients, no photographic texture.
Composition: symmetrical layout on a clean label shape (rectangle, oval or shield) centred with even margins, interior areas where words would go left as blank colour fields.
Presentation: label artwork only — no bottle, no jar, no mockup, no lettering. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "menu-bg",
    label: "Menu background",
    group: "print",
    description: "Plain backdrop with decorated edges, ready for text to be printed.",
    placeholder: "e.g. dark green background, fine gold leaf ornaments",
    direction: (subject) => `Create a menu background about: ${subject}.
Composition: portrait sheet with a wide calm centre left entirely free for text, decoration confined to the outer margins as a light border, corners balanced, nothing crossing the middle. ${TALL_SAFE}
Style: elegant restrained treatment, subtle paper or linen texture, muted palette with one accent, fine ornamental linework, low contrast so type stays readable.
Presentation: no lettering, no prices, no dishes, no logos. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1200, height: 1600 },
  },

  // ── Photo ───────────────────────────────────────────────────────────
  {
    id: "portrait",
    label: "Portrait",
    group: "photo",
    description: "Portrait in studio light that brings out character.",
    placeholder: "e.g. 60-year-old carpenter, hands in front, warm light",
    direction: (subject) => `Create a photographic portrait of: ${subject}.
Style: 85mm lens look, wide aperture with the eyes tack sharp and the background dissolving, soft key at forty-five degrees with subtle fill and a hair light, natural skin texture kept intact, honest colour, no plastic retouching.
Composition: head and upper chest, subject slightly off-centre with comfortable headroom, gaze towards or just past the camera, uncluttered background. ${SQUARE_SAFE}
${ONE_SUBJECT}
Presentation: no watermark, no logo, no border.`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1280 },
  },
  {
    id: "landscape",
    label: "Landscape",
    group: "photo",
    description: "Wide-angle nature photo with strong depth.",
    placeholder: "e.g. misty valley, sunrise, lake in the distance",
    direction: (subject) => `Create a landscape photograph of: ${subject}.
Composition: wide-angle framing with a clear foreground anchor, readable midground and distant horizon, leading lines drawing the eye inward, horizon level and off-centre. ${WIDE_SAFE}
Style: golden-hour or blue-hour light with long soft shadows, atmospheric haze with distance, deep focus front to back, natural saturation without HDR halos.
Presentation: no people, no watermark, no lens flare artefacts. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1920, height: 1080 },
  },
  {
    id: "wildlife",
    label: "Wildlife",
    group: "photo",
    description: "Animal photo in a natural setting, shot with a long lens.",
    placeholder: "e.g. fox on snow, looking back",
    direction: (subject) => `Create a wildlife photograph of: ${subject}.
Style: long telephoto compression, wide aperture melting the background into smooth bokeh, sharp focus on the eye with a catchlight, soft early or late daylight, natural colour, no artificial staging.
Composition: animal at eye level, framed with space in the direction it faces, habitat suggested but never competing. ${WIDE_SAFE}
${ONE_SUBJECT}
Presentation: no fences, no people, no watermark. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1067 },
  },
  {
    id: "street",
    label: "Street",
    group: "photo",
    description: "Documentary-feel street photo that catches a moment.",
    placeholder: "e.g. crowd with umbrellas on a rainy Istanbul street",
    direction: (subject) => `Create a street photograph of: ${subject}.
Style: 35mm documentary look, available light only, honest colour or restrained muted grade, mild grain, deep enough focus to hold the scene, candid unposed feeling, decisive-moment timing.
Composition: layered frame with foreground and background interacting, subject placed against a clean pocket of contrast, natural framing from architecture. ${WIDE_SAFE}
Presentation: no posed models, no studio light, no watermark. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1067 },
  },
  {
    id: "night",
    label: "Night",
    group: "photo",
    description: "Night atmosphere with neon and long exposure.",
    placeholder: "e.g. neon-lit alley after rain",
    direction: (subject) => `Create a night photograph of: ${subject}.
Style: long exposure look with clean deep shadows, practical lights as the only sources, colourful neon reflections in wet surfaces, controlled highlight bloom, low noise, cool base tone with warm accents.
Composition: strong light-and-dark shapes, reflections used as a second composition, subject read through its glow rather than fill light. ${WIDE_SAFE}
Presentation: no lens flare overlays, no readable signage text, no watermark. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "aerial",
    label: "Aerial",
    group: "photo",
    description: "Top-down shot from a drone's view that turns into a pattern.",
    placeholder: "e.g. curving coastline, turquoise water",
    direction: (subject) => `Create an aerial drone photograph of: ${subject}.
Style: high vantage looking straight down or steeply oblique, flattened perspective turning the landscape into graphic pattern, crisp clear-air detail, natural colour, soft morning shadows giving relief.
Composition: strong geometry and repetition, one element breaking the pattern as a focal point, horizon excluded for the top-down variant. ${WIDE_SAFE}
Presentation: no map overlays, no markers, no watermark. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1067 },
  },
  {
    id: "black-white",
    label: "Black and white",
    group: "photo",
    description: "Monochrome frame that relies on contrast and texture.",
    placeholder: "e.g. portrait of an elderly woman standing in window light",
    direction: (subject) => `Create a black and white photograph of: ${subject}.
Style: monochrome only, full tonal range from deep printed blacks to clean whites, strong directional light carving shape, texture emphasised, fine film grain, no colour cast whatsoever.
Composition: built on value contrast and shadow shape rather than colour, subject separated from the background by tone alone. ${SQUARE_SAFE}
Presentation: no partial colour, no sepia tint, no border, no watermark. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1280 },
  },
  {
    id: "cinematic",
    label: "Cinematic frame",
    group: "photo",
    description: "Wide-ratio atmospheric scene, like a film still.",
    placeholder: "e.g. a single car on a night highway, headlights, rain",
    direction: (subject) => `Create a cinematic film still of: ${subject}.
Style: anamorphic widescreen look, motivated practical lighting with deep shadows, restrained teal-and-amber grading, shallow depth of field, subtle film grain, natural highlight rolloff.
Composition: wide frame with the subject off-centre, strong negative space carrying mood, clear depth layers, deliberate camera height. ${WIDE_SAFE}
Presentation: no subtitles, no letterbox bars drawn in, no watermark. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1920, height: 816 },
  },

  // ── Interior ────────────────────────────────────────────────────────
  {
    id: "architecture",
    label: "Architecture",
    group: "interior",
    description: "Building shot with clean lines that emphasises geometry.",
    placeholder: "e.g. brutalist library, concrete and glass, low angle",
    direction: (subject) => `Create an architectural photograph of: ${subject}.
Style: tilt-shift discipline — vertical lines perfectly parallel with no keystone distortion, even natural light modelling the volumes, clean shadow geometry, restrained colour, sharp material detail.
Composition: the structure framed with symmetry or a strong diagonal, generous space so it is never clipped awkwardly, calm sky. ${WIDE_SAFE}
Presentation: no people, no cars in the foreground, no readable signage. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1067 },
  },
  {
    id: "interior",
    label: "Interior",
    group: "interior",
    description: "Airy interior shot with a catalogue feel.",
    placeholder: "e.g. Scandinavian living room, light wood, linen sofa",
    direction: (subject) => `Create an interior photograph of: ${subject}.
Style: bright natural window light with soft shadows and warm bounce, balanced exposure holding detail in both window and room, vertical lines parallel, wide but undistorted lens, believable materials.
Composition: one-point or gentle two-point perspective, the room reading as spacious, a foreground element giving depth, tidy considered styling. ${WIDE_SAFE}
Presentation: no people, no clutter, no camera reflections. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1067 },
  },
  {
    id: "real-estate",
    label: "Real estate",
    group: "interior",
    description: "Bright, wide and honest room shot for a listing.",
    placeholder: "e.g. living room of a 2-bedroom flat with sea view, late afternoon light",
    direction: (subject) => `Create a real estate listing photograph of: ${subject}.
Style: bright even exposure with lifted shadows, mixed daylight and warm interior light balanced to neutral, everything sharp from front to back, straight verticals, honest proportions with no fisheye stretch.
Composition: shot from a corner at chest height to show the full space, doorways and windows squared to the frame, clear floor visible for scale. ${WIDE_SAFE}
Presentation: no people, no pets, no personal clutter, no agency watermark. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1067 },
  },
  {
    id: "iso-room",
    label: "Isometric room",
    group: "interior",
    description: "Miniature isometric interior that looks like a cutaway.",
    placeholder: "e.g. developer's study, two monitors and plants",
    direction: (subject) => `Create an isometric cutaway room of: ${subject}.
Style: true isometric projection with parallel edges, two walls and a floor forming an open corner, clean vector-like shading with two tones per surface, soft consistent light from one corner, tidy warm palette.
Composition: the whole room fits inside the frame as a compact diorama with even margins, furniture arranged on the same grid, no perspective drift. ${SQUARE_SAFE}
Presentation: no people, no ceiling, no ground shadow scene, no text. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "diorama",
    label: "Diorama",
    group: "interior",
    description: "Tilt-shift small world with a miniature model feel.",
    placeholder: "e.g. miniature fishing village, wooden pier",
    direction: (subject) => `Create a miniature diorama of: ${subject}.
Style: tilt-shift miniature effect with a narrow band of sharp focus and soft falloff above and below, handcrafted model materials, slightly oversaturated toy-like colour, soft even studio light, visible base edge suggesting a model.
Composition: the scene sits on a small round or square base floating in empty space, viewed from a slightly elevated angle, complete and uncropped. ${SQUARE_SAFE}
Presentation: no hands, no ruler, no workbench, no text. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },

  // ── Event ───────────────────────────────────────────────────────────
  {
    id: "invitation",
    label: "Invitation",
    group: "event",
    description: "Elegant invitation backdrop with the middle reserved for text.",
    placeholder: "e.g. wedding invitation, olive branch and cream tones",
    direction: (subject) => `Create invitation artwork about: ${subject}.
Composition: portrait card layout with a wide clean centre reserved for text, delicate decoration gathered at the top and bottom edges, symmetrical balance, comfortable margins. ${TALL_SAFE}
Style: elegant restrained illustration, soft muted palette, fine botanical or geometric linework, subtle paper texture, gentle watercolour washes at most.
Presentation: no lettering, no names, no dates, no envelope, no mockup. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1200, height: 1600 },
  },
  {
    id: "concert-poster",
    label: "Concert poster",
    group: "event",
    description: "Energetic, high-contrast poster for a music event.",
    placeholder: "e.g. underground electronic night, red and black",
    direction: (subject) => `Create concert poster artwork about: ${subject}.
Composition: portrait format with an explosive central image, deliberate empty band in the lower third for line-up text, strong diagonal energy, margins kept clean for trimming. ${TALL_SAFE}
Style: high-contrast gig poster language, two or three screen-printed inks with visible misregistration and halftone texture, gritty and loud, no soft gradients.
Presentation: no band names, no dates, no venue, no logos. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1200, height: 1600 },
  },
  {
    id: "celebration",
    label: "Celebration",
    group: "event",
    description: "Cheerful scene for birthday and greeting images.",
    placeholder: "e.g. birthday cake with confetti, pastel balloons",
    direction: (subject) => `Create a celebration image about: ${subject}.
Composition: joyful centred arrangement with confetti or motifs radiating outward, a calm middle area where a greeting could sit, even margins. ${SQUARE_SAFE}
Style: bright cheerful palette, soft festive lighting, gentle depth of field, tasteful rather than chaotic, no clip-art stiffness.
Presentation: no greetings, no numbers, no banners with lettering, no people's faces. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1080, height: 1080 },
  },
  {
    id: "corporate-event",
    label: "Corporate event",
    group: "event",
    description: "Serious, modern image for conferences and launches.",
    placeholder: "e.g. technology summit, stage with blue lighting",
    direction: (subject) => `Create a corporate event key visual about: ${subject}.
Composition: wide framing with a confident abstract or architectural focal form, a calm zone across the lower half for event details, symmetrical or strongly ordered balance. ${WIDE_SAFE}
Style: professional and modern, restrained palette of two brand-like colours plus neutrals, clean lighting, subtle depth, nothing playful or noisy.
Presentation: no event names, no dates, no speaker photos, no logos, no stage screens with content. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1920, height: 1080 },
  },

  // ── Education ───────────────────────────────────────────────────────
  {
    id: "science-illustration",
    label: "Scientific illustration",
    group: "education",
    description: "Textbook-grade illustration, clean and accurate.",
    placeholder: "e.g. cross-section of a plant cell, organelles shown separately",
    direction: (subject) => `Create a scientific illustration of: ${subject}.
Style: clean textbook illustration, accurate structure, flat colour fills with light shading to show volume, thin consistent outlines, distinct colour coding per part, no artistic flourish, no dramatic lighting.
Composition: the subject centred and shown from the clearest angle, parts separated enough to be distinguishable, plain background, even margins. ${SQUARE_SAFE}
Presentation: no labels, no leader lines, no arrows, no captions. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "anatomy",
    label: "Anatomy",
    group: "education",
    description: "Anatomical drawing showing muscle and skeletal structure.",
    placeholder: "e.g. human shoulder girdle, muscles visible",
    direction: (subject) => `Create an anatomical illustration of: ${subject}.
Style: medical illustration discipline, anatomically correct proportions, muted natural tissue colours, soft airbrushed volume, clear separation between structures, restrained specular sheen.
Composition: the structure isolated on a plain field, shown from the standard anatomical view, centred with even margins. ${SQUARE_SAFE}
Presentation: no labels, no arrows, no scale bars, no gore, no clinical photography. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "exploded-view",
    label: "Exploded view",
    group: "education",
    description: "Technical product view with the parts pulled apart.",
    placeholder: "e.g. wireless headphone parts, driver and housing",
    direction: (subject) => `Create an exploded technical view of: ${subject}.
Style: clean product visualisation, parts separated along one clear axis with even spacing, consistent three-quarter angle, neutral studio lighting, accurate materials, subtle shadow under each component.
Composition: assembly order readable at a glance, the whole arrangement centred with even margins, alignment axis running diagonally through the frame. ${SQUARE_SAFE}
Presentation: no callout lines, no part numbers, no measurements, no text. ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "map-illustration",
    label: "Map illustration",
    group: "education",
    description: "Decorative map image with a hand-drawn feel.",
    placeholder: "e.g. map of an imaginary island, bays and forest",
    direction: (subject) => `Create an illustrated map of: ${subject}.
Style: hand-drawn cartography, aged paper tone, fine ink coastlines and hachured relief, muted watercolour fills for terrain types, decorative compass rose, consistent symbol language for settlements and forests.
Composition: the mapped area fills the frame with a simple border, orientation clear, density even so no corner is empty. ${SQUARE_SAFE}
Presentation: no place names, no legend text, no coordinates, no title cartouche lettering. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "blueprint",
    label: "Technical drawing",
    group: "education",
    description: "Engineering view with white lines on a blue background.",
    placeholder: "e.g. classic bicycle frame, side view",
    direction: (subject) => `Create a blueprint technical drawing of: ${subject}.
Style: deep blueprint blue ground with fine white line work, orthographic projection, uniform thin lines with heavier outlines, faint construction grid, dashed hidden edges, no shading and no perspective.
Composition: the subject drawn flat from one clean orthographic view, centred with even margins, grid continuing to the edges.
Presentation: no dimensions, no annotations, no title block text, no stamps. ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1600, height: 1067 },
  },
  // ── Food ────────────────────────────────────────────────────────────
  {
    id: "food-hero",
    label: "Food hero",
    group: "food",
    description: "Appetising single-plate shot for menus and ads.",
    placeholder: "e.g. lamb shank with charred aubergine, bulgur pilaf on the side",
    direction: (subject) => `Create an appetite-driven hero food photograph of: ${subject}.
${PHOTOREAL}
Light: one large window-like source from the back left at a low angle so steam, glaze and crumb edges catch it, a white bounce filling the front just enough to keep the shadow side readable.
Camera: 45-degree hero angle on a 50mm equivalent, aperture wide enough that the far rim of the plate softens while the hero bite stays razor sharp.
Styling: ${REAL_FOOD} Real ceramic with honest glaze variation, linen with genuine creases, an ingredient cue or two placed as if left there rather than arranged.
Composition: dish slightly off centre with breathing room above. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "restaurant-dish",
    label: "Restaurant plate",
    group: "food",
    description: "Fine-dining presentation, from above, on a dark surface.",
    placeholder: "e.g. plate with beetroot jelly and goat cheese cream",
    direction: (subject) => `Create a fine-dining overhead plating photograph of: ${subject}.
${PHOTOREAL}
Light: soft directional key from the upper left, controlled speculars on sauce and glaze, a gentle gradient across the table so the frame keeps depth despite the flat angle.
Camera: true top down, lens centred over the plate so the rim stays circular with no keystone.
Styling: ${REAL_FOOD} Restrained modern plating on dark stone or matte ceramic, negative space respected, precise without looking synthetic.
Composition: plate centred with a generous margin. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "drink-pour",
    label: "Drink pour",
    group: "food",
    description: "Drink poured in a frozen moment, with splash and steam.",
    placeholder: "e.g. orange juice poured into an iced glass",
    direction: (subject) => `Create a high-speed liquid photograph of: ${subject}.
${PHOTOREAL}
Motion: the pour is frozen by a very short flash duration. Droplets are crisp, the stream shows real surface tension, a natural crown forms where it lands and bubbles rise at believable sizes.
Light: hard rim from behind so the liquid glows and the glass edges read, a dark gradient behind so highlights separate, a small kicker in front to keep the near side alive.
Camera: slightly below eye level so the glass has presence, 100mm equivalent, tight depth of field on the pour point.
Detail: condensation beads of varied size on cold glass, honest refraction through the liquid. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "dessert",
    label: "Dessert",
    group: "food",
    description: "Dessert shot that shows its layers and texture.",
    placeholder: "e.g. cut slice of pistachio baklava, syrup sheen",
    direction: (subject) => `Create a texture-forward dessert photograph of: ${subject}.
${PHOTOREAL}
Focus: the cut face is the subject. Layers, crumb structure, air pockets and filling viscosity are all legible at a glance.
Light: soft side light raking across the cut so every layer casts its own small shadow, warm bounce underneath, no flat frontal fill.
Styling: ${REAL_FOOD} A little mess is welcome: a crumb trail, a drip caught mid run, a dusting that fell where gravity put it.
Camera: near eye level, 90mm equivalent macro, shallow focus holding the front edge. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "coffee",
    label: "Coffee",
    group: "food",
    description: "Cup, steam and milk pattern; café warmth.",
    placeholder: "e.g. latte in a ceramic cup, rosetta pattern",
    direction: (subject) => `Create a warm café photograph of: ${subject}.
${PHOTOREAL}
Light: window light from the side with a soft visible falloff, warm bounce off a wooden surface, gentle steam catching the backlight.
Detail: real crema texture with fine bubbles, latte art sitting in the surface rather than floating on it, ceramic with honest glaze variation, a saucer and spoon that have been touched.
Camera: 35mm equivalent at natural sitting height, shallow depth so the café behind falls into unreadable bokeh. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "bakery",
    label: "Bakery",
    group: "food",
    description: "Bread and pastry; crust and crumb texture.",
    placeholder: "e.g. sourdough with a cracked crust, dusting of flour",
    direction: (subject) => `Create a rustic bakery photograph of: ${subject}.
${PHOTOREAL}
Detail: the crust is the point. Blistering, scoring that opened unevenly, flour settled into the cracks, an open crumb with irregular alveoli if the piece is cut.
Light: low warm side light so the crust topography casts long micro shadows, dark surroundings, no flat fill.
Surface: floured wood or worn steel with real scratches and stray flour, linen that has been used.
Camera: 50mm equivalent with a slight overhead tilt, focus deep enough that crust detail holds across the loaf. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "ingredients",
    label: "Ingredient layout",
    group: "food",
    description: "Top-down arrangement of raw ingredients for a recipe.",
    placeholder: "e.g. tomato, basil, garlic, olive oil",
    direction: (subject) => `Create a top-down ingredients photograph of: ${subject}.
${PHOTOREAL}
Arrangement: grouped the way a cook leaves things mid prep. Loose piles, a knife set down, a bowl half filled. Never a symmetrical grid.
Detail: produce carries real blemishes, soil traces, uneven ripeness and natural sheen; herbs show wilt at the cut ends.
Light: soft overhead diffusion with a directional bias so each item casts a short believable shadow that says it is sitting on the surface.
Camera: true top down, even focus edge to edge. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "street-food",
    label: "Street food",
    group: "food",
    description: "At the stall, in lively street light.",
    placeholder: "e.g. chicken doner wrap in paper, glow of the embers",
    direction: (subject) => `Create a street-food photograph of: ${subject}.
${PHOTOREAL}
Setting: a working stall. A real grill, mismatched containers, a hand-written paper wrapper, background bustle rendered as soft movement rather than sharp detail.
Light: mixed and honest — warm tungsten from the stall, cool daylight spilling in, a little smoke haze catching both. The colour casts are left alone rather than neutralised.
Camera: 35mm equivalent, close and slightly hurried framing, shallow focus on the food, a hint of motion blur in the hands behind. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "menu-photo",
    label: "Menu photo",
    group: "food",
    description: "Plate on a white background, ready for an ordering app.",
    placeholder: "e.g. cheeseburger and apple-slice fries",
    direction: (subject) => `Create a clean delivery-menu photograph of: ${subject}.
${PHOTOREAL}
Background: seamless white to very light neutral, evenly lit, nothing competing with the dish, a soft true contact shadow so the plate sits rather than floats.
Light: large soft key with even fill and colour accurate enough that the customer gets what they ordered.
Camera: 45-degree angle, 50mm equivalent, focus deep enough that the whole dish is sharp.
Styling: ${REAL_FOOD} The portion is honest — what the kitchen actually serves. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "cocktail",
    label: "Cocktail",
    group: "food",
    description: "Cocktail in bar light, with glass and ice play.",
    placeholder: "e.g. negroni, orange peel garnish, large ice cube",
    direction: (subject) => `Create a moody bar photograph of: ${subject}.
${PHOTOREAL}
Light: dark bar ambience with a narrow warm key raking the glass, a strong back rim letting the liquid transmit its colour, deep falloff into near black.
Detail: clear ice with real internal fracture and slow melt, garnish with visible oils on the peel, glass with true refraction and clean speculars.
Camera: slightly below rim height, 85mm equivalent, very shallow focus on the near edge of the glass. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  // ── Fashion ─────────────────────────────────────────────────────────
  {
    id: "fashion-model",
    label: "Model shoot",
    group: "fashion",
    description: "Full-length studio clothing shoot, for e-commerce.",
    placeholder: "e.g. woman model wearing a beige trench coat, natural stance",
    direction: (subject) => `Create a full-length studio fashion photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Light: large softbox key at 45 degrees with a reflector opposite, a subtle hair light separating the shoulders from the backdrop, even falloff down to the shoes.
Garment: fabric behaves like fabric — real drape, weight-appropriate folds, visible weave, seams and stitching that follow the body, a natural crease where the arm bends.
Pose: relaxed and human, weight on one leg, hands doing something rather than hanging, eyeline calm.
Camera: 85mm equivalent from chest height, full body inside the frame with headroom. ${TALL_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1536 },
  },
  {
    id: "lookbook",
    label: "Lookbook",
    group: "fashion",
    description: "Seasonal shoot on location with an editorial feel.",
    placeholder: "e.g. linen suit, model walking down a Mediterranean street",
    direction: (subject) => `Create an editorial lookbook photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Setting: a real location with character — weathered walls, natural clutter, light that belongs to the place rather than to a studio.
Light: available light shaped only slightly, strong direction accepted, deep shadows allowed, colour temperature left honest.
Movement: the model is mid-stride or mid-turn, fabric carries the motion, a trace of natural blur at the hem.
Camera: 35mm equivalent, environment given room around the figure. ${TALL_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1536 },
  },
  {
    id: "apparel-flat",
    label: "Ghost mannequin",
    group: "fashion",
    description: "Garment filled out but without a mannequin; the e-commerce standard.",
    placeholder: "e.g. navy men's shirt, front view",
    direction: (subject) => `Create a ghost-mannequin apparel photograph of: ${subject}.
${PHOTOREAL}
Form: the garment holds a filled human shape with no body visible — shoulders, chest and sleeves have real volume, the neckline shows the inside of the collar, nothing collapses flat.
Light: broad even studio light, shadowless on the backdrop but with enough shaping across the garment to read the fabric's weight and weave.
Detail: buttons, stitching, labels and texture all crisp; the colour is accurate enough to sell against.
Background: seamless pure white with a faint contact shadow only. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "accessory",
    label: "Accessory",
    group: "fashion",
    description: "Display shot of a piece such as a bag, belt or hat.",
    placeholder: "e.g. leather shoulder bag, brass buckle",
    direction: (subject) => `Create a boutique accessory photograph of: ${subject}.
${PHOTOREAL}
Material: leather grain, metal brushing, stitching pitch and edge paint are all legible; the piece shows the faint handling marks of something real rather than a render.
Light: soft key with a controlled specular sweep across the metal, a second small source picking out the texture on the shadow side.
Staging: the piece sits or leans on a simple stone or fabric surface with a true contact shadow, no busy props.
Camera: 85mm equivalent, three-quarter angle, focus stacked so the whole piece stays sharp. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "beauty-closeup",
    label: "Beauty close-up",
    group: "fashion",
    description: "Close portrait that brings out skin and makeup detail.",
    placeholder: "e.g. copper-toned eye makeup, natural brows",
    direction: (subject) => `Create a beauty close-up photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Light: beauty dish above and slightly in front with a reflector under the chin, producing a soft loop shadow and a clean catchlight in both eyes.
Detail: makeup sits on skin rather than replacing it — pigment texture, a little product edge, individual lashes and brow hairs, natural lip lines.
Camera: 100mm equivalent macro, focus on the near eye, depth shallow enough that the ear softens.
Framing: crop from mid forehead to chin, subject centred. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "streetwear",
    label: "Street style",
    group: "fashion",
    description: "Everyday clothing in the city, in natural light.",
    placeholder: "e.g. oversized hoodie, young person sitting on city steps",
    direction: (subject) => `Create a street-style photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Setting: real pavement, real graffiti, real signage out of focus behind; nothing staged looking.
Light: overcast diffusion or late afternoon sun with hard edges accepted, reflected colour from nearby surfaces left in.
Attitude: candid rather than posed — caught between moments, gaze off camera.
Camera: 28mm equivalent, low angle, slight perspective distortion accepted as part of the look. ${TALL_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1536 },
  },
  {
    id: "shoe",
    label: "Shoes",
    group: "fashion",
    description: "Shoe shot with material and sole detail.",
    placeholder: "e.g. white leather sneaker, rubber sole",
    direction: (subject) => `Create a studio footwear photograph of: ${subject}.
${PHOTOREAL}
Angle: three-quarter front so the profile, the toe box and the outsole edge all read in one view.
Material: leather grain, mesh weave, suede nap, rubber matte and lace fibre each render differently under the same light — that difference is the point.
Light: large soft key from the front left, a narrow strip highlighting the sole edge, a gentle gradient backdrop so the silhouette separates.
Detail: real stitching, eyelet metal, a laced tongue that sits naturally, a true contact shadow. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "eyewear",
    label: "Eyewear",
    group: "fashion",
    description: "Eyewear shot with controlled lens reflections.",
    placeholder: "e.g. sunglasses with a thin metal frame",
    direction: (subject) => `Create a precision eyewear photograph of: ${subject}.
${PHOTOREAL}
Reflection control: the lenses show a single clean gradient reflection rather than a mirrored room; the frame's metal carries a controlled specular sweep that follows its curve.
Detail: hinge screws, temple engraving, nose pads and lens edge thickness are all legible.
Light: two large strip sources shaping the frame from both sides, backdrop lit separately to a soft gradient.
Camera: 100mm equivalent, slight three-quarter angle, focus stacked across the full depth. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  // ── Automotive ──────────────────────────────────────────────────────
  {
    id: "car-studio",
    label: "Car studio",
    group: "automotive",
    description: "In a dark studio, lit to trace the body lines.",
    placeholder: "e.g. midnight blue electric sedan, three-quarter angle",
    direction: (subject) => `Create a studio automotive photograph of: ${subject}.
${PHOTOREAL}
Light: long overhead strip sources sweeping the body so a continuous highlight traces the shoulder line from headlight to tail, dark surroundings, controlled reflections that describe the surface curvature instead of showing the room.
Surface: automotive paint reads as clear-coat over metallic base — deep, wet, with a real fresnel brightening at grazing angles. Glass is genuinely transparent with correct interior falloff.
Angle: three-quarter front from just below the beltline so the car looks planted.
Ground: polished dark floor with a soft accurate reflection, no floating. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "car-lifestyle",
    label: "Car on location",
    group: "automotive",
    description: "Vehicle on the road or in a landscape, in real light.",
    placeholder: "e.g. grey SUV parked on a mountain road, sunset",
    direction: (subject) => `Create an on-location automotive photograph of: ${subject}.
${PHOTOREAL}
Setting: a real road with real asphalt texture, roadside detail and a landscape that has weather in it.
Light: low sun with long shadows and warm rim along the roofline, sky reflected honestly in the paint and glass, a little atmospheric haze at distance.
Detail: tyre sidewall lettering, brake dust, dust film on the lower body — the car has been driven.
Camera: 35mm equivalent from a low position, horizon level, car placed off centre with the road leading in. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "car-detail",
    label: "Car detail",
    group: "automotive",
    description: "Close-up of a part such as a headlight, wheel or badge.",
    placeholder: "e.g. matrix LED headlight unit, night",
    direction: (subject) => `Create a close-up automotive detail photograph of: ${subject}.
${PHOTOREAL}
Focus: one component fills the frame. Machining marks, lens optics, panel gap tolerance and fastener detail are all legible.
Light: a narrow raking source revealing the surface form, plus a small hard specular to give the metal or lens its snap.
Depth: very shallow, with the falloff itself describing the curvature of the panel.
Camera: 100mm equivalent macro, tight crop, no full-car context. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "car-interior",
    label: "Car interior",
    group: "automotive",
    description: "Interior with the cockpit and material texture.",
    placeholder: "e.g. cockpit with leather seats, digital instrument cluster",
    direction: (subject) => `Create an automotive interior photograph of: ${subject}.
${PHOTOREAL}
Light: daylight through the glass with a soft fill inside so the dark trim keeps detail, screens glowing at a believable brightness rather than blown out.
Material: leather grain and perforation, stitched seams, brushed aluminium, soft-touch plastic and Alcantara each respond differently to the same light.
Camera: 20mm equivalent from the rear seat or door aperture, verticals kept straight, deep focus from the wheel to the far window. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "motorcycle",
    label: "Motorcycle",
    group: "automotive",
    description: "Motorcycle shot that brings out mechanical detail.",
    placeholder: "e.g. café racer, chrome exhaust, in front of a brick wall",
    direction: (subject) => `Create a motorcycle photograph of: ${subject}.
${PHOTOREAL}
Emphasis: the machine is mostly exposed mechanics — engine fins, welds, cable routing, chain and sprocket, fastener heads are all visible and correct.
Light: directional side light that separates chrome from painted tank from matte engine casing, dark background so the silhouette holds.
Detail: honest patina — heat colour on the exhaust, a little road grime in the recesses, worn grips.
Camera: 50mm equivalent at hub height, side-on or shallow three-quarter. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "car-night",
    label: "Car at night",
    group: "automotive",
    description: "Wet asphalt, neon reflections, night atmosphere.",
    placeholder: "e.g. red sports car, wet city street",
    direction: (subject) => `Create a night automotive photograph of: ${subject}.
${PHOTOREAL}
Light: practical city sources only — signage, street lamps, the car's own lights. Mixed colour temperatures left uncorrected, strong falloff, deep blacks that still hold detail.
Ground: wet asphalt with real specular streaks and a broken reflection that follows the surface texture rather than a mirror.
Atmosphere: slight haze so light sources bloom naturally, distant lights rendered as honest out-of-focus points.
Camera: 35mm equivalent, long-exposure feel with the car sharp and any passing traffic drawn as light trails. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  // ── Corporate ───────────────────────────────────────────────────────
  {
    id: "headshot",
    label: "Corporate portrait",
    group: "corporate",
    description: "Professional headshot for LinkedIn and bios.",
    placeholder: "e.g. woman executive in a dark suit, neutral background",
    direction: (subject) => `Create a corporate headshot photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Light: soft key just off axis with a fill reflector, a hair light lifting the head from the backdrop, a clean single catchlight in each eye.
Expression: approachable and composed, a genuine slight smile that reaches the eyes rather than a held pose.
Wardrobe: business attire with real fabric behaviour, collar and lapel sitting naturally.
Camera: 85mm equivalent at eye level, head and shoulders, backdrop a soft neutral gradient. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "team-photo",
    label: "Team photo",
    group: "corporate",
    description: "Team shot that looks natural in the office.",
    placeholder: "e.g. five-person software team, open office",
    direction: (subject) => `Create a natural team photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Arrangement: people stand at slightly different distances and angles as a real group does, some mid-conversation, nobody in a rigid line.
Light: window daylight as the key with a gentle fill, everyone lit well enough to be recognisable without looking flash-lit.
Setting: a working office with genuine clutter — screens on, mugs, cables, a whiteboard that has been used.
Camera: 35mm equivalent at chest height, deep enough focus that every face is sharp. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "office-lifestyle",
    label: "Office life",
    group: "corporate",
    description: "Natural office frame that catches a moment of work.",
    placeholder: "e.g. person writing on a whiteboard in a meeting",
    direction: (subject) => `Create a candid workplace photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Moment: caught mid-task rather than posed for the camera — hands doing something, attention elsewhere, a colleague partly in frame.
Light: mixed office daylight and overhead practicals, honest colour, screen glow on faces where it belongs.
Setting: a real desk with real mess. Nothing tidied for the shot.
Camera: 35mm equivalent, shallow focus separating the subject from the room. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "linkedin-banner",
    label: "LinkedIn cover",
    group: "corporate",
    description: "Plain, wide corporate image for a profile cover.",
    placeholder: "e.g. architectural lines, cool blue tones",
    direction: (subject) => `Create a wide professional profile banner background of: ${subject}.
Style: restrained and corporate, abstract or architectural rather than literal, a calm palette with one accent, gentle depth.
Composition: the left third stays quiet because a profile photograph overlaps it, visual interest lives on the right, nothing important near any edge. ${WIDE_SAFE}
Finish: clean gradients, subtle grain, no busy detail that would fight overlaid text. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1584, height: 396 },
  },
  {
    id: "report-cover",
    label: "Report cover",
    group: "corporate",
    description: "Serious image for annual report and presentation covers.",
    placeholder: "e.g. glass skyscraper facade, view from below",
    direction: (subject) => `Create a dignified annual-report cover image of: ${subject}.
${PHOTOREAL}
Tone: serious and confident, one strong idea rather than a collage, generous negative space in the upper third where a title will sit.
Light: clean directional light with disciplined contrast; the palette stays close to neutral with a single restrained accent.
Camera: deliberate framing with straight verticals and no distracting foreground. ${TALL_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1240, height: 1754 },
  },
  {
    id: "business-abstract",
    label: "Corporate abstract",
    group: "corporate",
    description: "Neutral abstract backdrop for presentation and site sections.",
    placeholder: "e.g. soft blue-grey waves, thin lines of light",
    direction: (subject) => `Create a neutral corporate abstract background of: ${subject}.
Style: smooth forms with soft depth, a muted professional palette, one accent hue used sparingly, nothing that reads as a specific object.
Contrast: kept low and even so text placed anywhere stays legible; no hotspot, no dark corner.
Finish: subtle grain, gentle vignette, clean gradients with no banding. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1920, height: 1080 },
  },
  // ── Photo (more) ────────────────────────────────────────────────────
  {
    id: "studio-headshot",
    label: "Studio portrait",
    group: "photo",
    description: "Portrait with character in controlled light.",
    placeholder: "e.g. bearded man, hard light from the side",
    direction: (subject) => `Create a controlled studio portrait of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Light: a single hard source through a small modifier, deliberate shadow shapes across the face, a dark background so the falloff carries the mood.
Expression: settled and unperformed, eyes engaged with the lens.
Detail: hair renders as separate strands at the rim, fabric keeps its weave, catchlights match the source shape.
Camera: 105mm equivalent, focus locked on the near eye, background well behind the subject. ${TALL_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1536 },
  },
  {
    id: "sports",
    label: "Sports moment",
    group: "photo",
    description: "Frame where motion is frozen and effort shows.",
    placeholder: "e.g. cyclist in a corner, flying mud",
    direction: (subject) => `Create a sports action photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Motion: peak action frozen — muscle tension, strain in the face, debris and spray suspended mid air, fabric deformed by speed.
Light: strong natural light with hard edges, or stadium practicals with honest colour; backlight preferred so sweat and particles glow.
Camera: 300mm equivalent from a low angle, very shallow depth, the background compressed into unreadable colour.
Framing: leave room in the direction of travel. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "documentary",
    label: "Documentary",
    group: "photo",
    description: "Unstaged real moment that tells a story.",
    placeholder: "e.g. fisherman setting up his stall at the market, morning light",
    direction: (subject) => `Create a documentary photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Approach: nothing arranged. Available light only, imperfect framing accepted, a foreground element cutting into the edge as it would in reality.
Moment: the subject is absorbed in what they are doing and unaware of the camera.
Detail: worn tools, working hands, the specific mess of a real place.
Camera: 35mm equivalent, deep enough focus to hold the context. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "long-exposure",
    label: "Long exposure",
    group: "photo",
    description: "Time shown through flowing water, clouds and light trails.",
    placeholder: "e.g. waves flowing over a rocky shore, dusk",
    direction: (subject) => `Create a long-exposure photograph of: ${subject}.
${PHOTOREAL}
Time: moving elements smear into continuous form — water becomes silk, clouds stretch along their path, lights draw unbroken trails — while everything static stays perfectly sharp.
Light: twilight or night with a wide dynamic range held throughout, no blown highlights, deep shadows still carrying detail.
Camera: tripod-locked wide angle, small aperture giving subtle sunstars on point sources, horizon dead level. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "drone-landscape",
    label: "Drone landscape",
    group: "photo",
    description: "Landscape from above, emphasising pattern and scale.",
    placeholder: "e.g. winding river and fields, morning mist",
    direction: (subject) => `Create an aerial drone photograph of: ${subject}.
${PHOTOREAL}
Altitude: high enough that the land reads as pattern and scale, low enough that texture survives — individual trees, field furrows and roof edges are still visible.
Light: low sun raking across the terrain so every ridge and furrow casts a shadow that builds the relief.
Atmosphere: real aerial perspective — distant ground loses contrast and shifts cooler.
Camera: 24mm equivalent looking down at 45 to 70 degrees, no fisheye distortion, horizon straight if visible. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "still-life",
    label: "Still life",
    group: "photo",
    description: "Arrangement of objects set up in classic light.",
    placeholder: "e.g. copper pitcher, dried branches, linen cloth",
    direction: (subject) => `Create a classical still-life photograph of: ${subject}.
${PHOTOREAL}
Light: one window-like source from the side, everything else falling into controlled darkness — the chiaroscuro does the composing.
Materials: each surface answers the light differently: metal reflects, ceramic scatters, cloth absorbs, glass transmits.
Arrangement: deliberate but not symmetrical, objects overlapping in depth, a little dust and patina left in.
Camera: 85mm equivalent slightly above the table, focus deep enough to hold the whole group. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  // ── Product (more) ──────────────────────────────────────────────────
  {
    id: "product-white",
    label: "White background product",
    group: "product",
    description: "Shot on a pure white background that meets marketplace rules.",
    placeholder: "e.g. stainless steel water bottle, front view",
    direction: (subject) => `Create a marketplace-compliant product photograph of: ${subject}.
${PHOTOREAL}
Background: pure white, evenly lit corner to corner, with only a faint soft contact shadow directly beneath the product so it does not float.
Light: two large diffused sources plus a gentle top light, speculars controlled to describe form without blowing out, no visible studio reflections in glossy surfaces.
Product: fills about eighty-five percent of the frame, dead straight-on or a slight three-quarter, no props, no packaging, nothing cropped.
Detail: focus stacked so the near and far edges are equally sharp, colour true to the physical item. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "product-hand",
    label: "Product in hand",
    group: "product",
    description: "In-hand shot that gives a sense of scale and use.",
    placeholder: "e.g. hand holding a wireless earbud case",
    direction: (subject) => `Create an in-hand product photograph of: ${subject}.
${PHOTOREAL} ${REAL_SKIN}
Hand: a real hand holding the object the way it is actually used — natural grip pressure, skin deforming slightly where it presses, nails and knuckles unretouched.
Scale: the hand exists to tell the viewer how big the thing is, so the proportion must be exactly right.
Light: soft window key with a warm bounce, shallow depth isolating the product from a quiet background.
Camera: 50mm equivalent at the user's own eye line. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "product-group",
    label: "Product family",
    group: "product",
    description: "Several products from the same line together.",
    placeholder: "e.g. ceramic mugs in three different colours",
    direction: (subject) => `Create a product family photograph of: ${subject}.
${PHOTOREAL}
Arrangement: pieces staggered in depth rather than lined up flat, overlapping slightly, the hero item forward and sharpest.
Consistency: identical lighting and colour treatment across every piece so they read as one family.
Light: broad soft key with a subtle rim separating each silhouette from the next, single shared shadow direction.
Background: clean seamless neutral with a gentle gradient. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "product-detail",
    label: "Product detail",
    group: "product",
    description: "Close-up where material and craftsmanship show.",
    placeholder: "e.g. stitching detail of a leather wallet",
    direction: (subject) => `Create an extreme close-up material photograph of: ${subject}.
${PHOTOREAL}
Subject: a small region of the product filling the frame — stitching, weave, machining, knurling or grain, whatever proves the quality.
Light: hard raking light almost parallel to the surface so every texture element casts its own shadow and the microrelief becomes visible.
Depth: shallow, with the plane of focus running along the detail and the rest dissolving.
Camera: true macro, 100mm equivalent, no context, no full product. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "electronics",
    label: "Electronics",
    group: "product",
    description: "Device shot with controlled screen and surface.",
    placeholder: "e.g. thin laptop, screen on",
    direction: (subject) => `Create a technology product photograph of: ${subject}.
${PHOTOREAL}
Surfaces: anodised aluminium, glass and matte polymer each render distinctly; the glass shows a single disciplined gradient reflection rather than a mirrored room.
Screen: lit at a believable brightness with visible pixel structure at close range, never a pasted flat rectangle.
Light: long strip sources tracing the edges of the device, a soft fill keeping the dark surfaces from crushing.
Camera: 85mm equivalent, slight three-quarter, focus stacked, clean gradient backdrop with a true contact shadow. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "watch",
    label: "Watch",
    group: "product",
    description: "Watch shot with dial and case detail.",
    placeholder: "e.g. steel-case diver's watch, blue dial",
    direction: (subject) => `Create a horological product photograph of: ${subject}.
${PHOTOREAL}
Detail: dial printing, applied indices, hand bevels, crystal edge, bracelet link finishing and case brushing versus polishing are all resolved.
Reflection: the crystal carries one clean sweep of light, not a room; the polished bevels catch a narrow bright line that follows their geometry.
Light: tent-style diffusion with two targeted speculars, deep enough contrast that the case shape reads.
Camera: 100mm equivalent macro at a slight angle, focus stacked from crown to bracelet. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "product-floating",
    label: "Floating product",
    group: "product",
    description: "Shot that looks weightless and gives an ad feel.",
    placeholder: "e.g. perfume bottle suspended in mid-air",
    direction: (subject) => `Create a levitating advertising product photograph of: ${subject}.
${PHOTOREAL}
Suspension: the object hangs in space with no support visible, tilted slightly off axis so it reads as floating rather than pasted.
Light: dramatic directional key with a strong rim, the lighting consistent with an object in mid air — nothing beneath it bounces light upward.
Environment: a clean gradient or softly out-of-focus field, optionally a few elements suspended with it obeying the same gravity-free logic.
Camera: 85mm equivalent, slightly low angle so the object dominates. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  // ── Interior (more) ─────────────────────────────────────────────────
  {
    id: "restaurant-interior",
    label: "Restaurant interior",
    group: "interior",
    description: "Venue shot that sells the atmosphere and light.",
    placeholder: "e.g. warmly lit bistro, wooden tables",
    direction: (subject) => `Create an interior hospitality photograph of: ${subject}.
${PHOTOREAL}
Light: the venue's own fixtures doing the work — warm pendants, candles, a little daylight at the window — mixed temperatures kept honest, deep pools of shadow allowed.
Detail: laid tables with real place settings, chairs slightly out of alignment, a glass half full: signs that people are about to sit down.
Camera: 20mm equivalent at standing height with verticals kept perfectly straight, focus deep from the near table to the back wall. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "hotel-room",
    label: "Hotel room",
    group: "interior",
    description: "Airy room shot for a booking page.",
    placeholder: "e.g. suite with sea view, morning light",
    direction: (subject) => `Create a hospitality interior photograph of: ${subject}.
${PHOTOREAL}
Light: bright natural daylight through the window with the view outside correctly exposed rather than blown white, interior lamps switched on for warmth.
Staging: bed made with real fabric weight and crisp folds, towels placed by hand, nothing plastic-looking.
Camera: 18mm equivalent from a corner at chest height, verticals dead straight, focus deep across the whole room. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "office-space",
    label: "Office space",
    group: "interior",
    description: "Architectural shot of a workspace.",
    placeholder: "e.g. open office with glass partitions, green plants",
    direction: (subject) => `Create an architectural workplace photograph of: ${subject}.
${PHOTOREAL}
Light: daylight-led with the ceiling fixtures on at a low level, glass partitions showing believable reflection and transmission at once.
Detail: real workplace life — a chair pushed back, a jacket over a seat, cables reaching a monitor — without becoming messy.
Camera: 20mm equivalent, one-point or gentle two-point perspective, verticals straight, deep focus. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "exterior-night",
    label: "Night facade",
    group: "interior",
    description: "Illuminated building facade, blue hour.",
    placeholder: "e.g. modern villa facade, pool reflection",
    direction: (subject) => `Create a blue-hour architectural exterior photograph of: ${subject}.
${PHOTOREAL}
Timing: the sky still holds deep blue while the building's own lighting reads warm — the classic balance where neither wins.
Light: interior glow spilling through glazing, ground-level uplighting on the material, everything else falling to shadow.
Detail: material texture survives at night, windows show a hint of interior rather than flat glow, reflections in water or paving are broken by real surface texture.
Camera: tripod-locked 24mm equivalent, verticals corrected, long exposure smoothing any water. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "garden",
    label: "Garden and landscaping",
    group: "interior",
    description: "Landscape design shot in natural light.",
    placeholder: "e.g. Mediterranean garden with stone paths, olive trees",
    direction: (subject) => `Create a landscape-design photograph of: ${subject}.
${PHOTOREAL}
Light: soft overcast or early morning sun so foliage keeps colour and no highlight burns out, dappled shade rendered honestly.
Planting: species look like themselves — leaf shape, growth habit and seasonal state all consistent, with the small irregularity of real plants.
Detail: paving joints, gravel grading, soil and mulch texture, a path that has been walked on.
Camera: 35mm equivalent at eye level, depth deep enough to hold foreground planting and the far boundary. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  // ── Brand (more) ────────────────────────────────────────────────────
  {
    id: "wordmark",
    label: "Wordmark",
    group: "brand",
    description: "Carefully crafted brand lettering made only of letters.",
    placeholder: "e.g. the word \"NORDA\", geometric sans letters",
    direction: (subject) => `Create a refined typographic wordmark for: ${subject}.
Craft: letterforms drawn as a single considered system — consistent stroke weight, optical rather than mechanical spacing, corrections at the round letters so they look the same size as the flat ones.
Style: flat vector, one colour on a plain field, no bevel, no gradient, no shadow, no container shape.
Composition: the word centred with generous even margins, baseline dead level.
Presentation: only the letters of the given name, nothing else, no tagline, no icon, no mockup, no alternate versions.`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "app-icon",
    label: "App icon",
    group: "brand",
    description: "App icon with rounded corners for the store.",
    placeholder: "e.g. cloud and lightning bolt, purple gradient background",
    direction: (subject) => `Create a mobile app store icon representing: ${subject}.
Form: a single rounded-square tile fully filling the frame, one bold central symbol with heavy visual weight so it survives at 60 pixels.
Style: modern gradient or flat fill, soft inner depth, crisp geometry, generous padding between the symbol and the tile edge.
Discipline: one idea only, no scene, no text, no letters, no small details, no drop shadow outside the tile. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "business-card",
    label: "Business card art",
    group: "brand",
    description: "Pattern or back-side design for a business card.",
    placeholder: "e.g. fine gold lines, dark navy background",
    direction: (subject) => `Create a business card back-face design of: ${subject}.
Style: restrained and premium, a pattern or mark that works at 85 by 55 millimetres, high contrast between the field and the motif.
Composition: the motif either fills the card as an even pattern or sits centred with wide margins; nothing important within five millimetres of the trim edge.
Finish: flat print-ready colour, no photographic texture, no mockup, no card shape drawn inside the image. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1035 },
  },
  {
    id: "stamp-seal",
    label: "Seal",
    group: "brand",
    description: "Circular stamp or seal mark.",
    placeholder: "e.g. handmade production seal, wheat ear",
    direction: (subject) => `Create a circular stamp or seal mark of: ${subject}.
Form: concentric structure — an outer ring, an inner field and a central motif — with the weight balanced so it reads as a single stamp.
Style: single ink colour, slightly imperfect edges as if pressed by hand, small breaks in the line where ink did not take.
Discipline: the motif only, no lettering around the ring unless the prompt asks for specific words.
Presentation: centred with even margin, flat on a plain field. ${SQUARE_SAFE}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "brand-mockup",
    label: "Brand presentation",
    group: "brand",
    description: "Presentation frame where the logo appears on a real surface.",
    placeholder: "e.g. embossed logo on a kraft box",
    direction: (subject) => `Create a brand presentation photograph of: ${subject}.
${PHOTOREAL}
Application: the mark sits on a real object and behaves like it — embossed, foiled, printed or engraved, following the surface curvature and catching light the way that finish would.
Light: soft directional key with a narrow specular that reveals the relief of the application, shallow depth of field.
Staging: one object, quiet neutral surroundings, honest material texture in the substrate.
Camera: 85mm equivalent, close three-quarter angle. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "badge",
    label: "Badge",
    group: "brand",
    description: "Quality or membership badge with a medal feel.",
    placeholder: "e.g. gold-rimmed premium quality badge",
    direction: (subject) => `Create a decorative badge emblem of: ${subject}.
Form: a symmetrical badge silhouette — shield, medal or ribboned crest — with layered depth between the outer frame, the field and the central motif.
Style: rich metallic or two-tone treatment, crisp inner detail, subtle bevel that reads at medium size.
Discipline: no text unless the prompt names specific words, no photographic background, nothing outside the badge outline. ${SQUARE_SAFE}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  // ── UI (more) ───────────────────────────────────────────────────────
  {
    id: "app-screenshot",
    label: "App screen",
    group: "ui",
    description: "Mock app screen for store images.",
    placeholder: "e.g. home screen of a fitness tracking app",
    direction: (subject) => `Create a clean mobile app interface screen for: ${subject}.
Layout: a believable phone screen — status bar, a clear header, content cards with consistent spacing and corner radius, a bottom navigation bar with simple icons.
Style: modern flat design with one accent colour, generous whitespace, a restrained shadow system, consistent icon weight.
Realism: alignment is pixel-accurate and the type hierarchy is obvious even though the words themselves are placeholder shapes.
Presentation: the screen fills the frame with no device bezel around it. ${TALL_SAFE}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1536 },
  },
  {
    id: "dashboard-ui",
    label: "Dashboard UI",
    group: "ui",
    description: "Admin dashboard made of charts and cards.",
    placeholder: "e.g. sales analytics dashboard, dark theme",
    direction: (subject) => `Create a data dashboard interface for: ${subject}.
Layout: a left sidebar, a top bar and a content grid of cards — a large chart, several small metric tiles and a table — all on a consistent spacing rhythm.
Charts: plausible data shapes with clean axes, restrained grid lines and a coherent series palette; nothing chaotic.
Style: professional, one accent hue, careful contrast, subtle elevation between surfaces.
Presentation: fills the frame edge to edge with no browser chrome. ${WIDE_SAFE}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1000 },
  },
  {
    id: "feature-icon",
    label: "Feature icon",
    group: "ui",
    description: "Single-colour explanatory icon for site sections.",
    placeholder: "e.g. shield and checkmark, security",
    direction: (subject) => `Create a single feature icon representing: ${subject}.
Style: line-and-fill hybrid on a consistent grid, uniform stroke weight, rounded joins, one accent colour plus a neutral.
Clarity: the concept reads instantly at 48 pixels — one metaphor, no scene, no perspective, no gradient mesh.
Composition: centred with even padding, geometry aligned to whole pixels. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "error-state",
    label: "Error state",
    group: "ui",
    description: "Warm illustration for 404 and error screens.",
    placeholder: "e.g. a lost compass, calm colours",
    direction: (subject) => `Create a friendly error-state illustration of: ${subject}.
Tone: reassuring rather than alarming — soft shapes, a calm palette, a touch of humour, nothing red or aggressive.
Style: flat vector with gentle depth, limited palette, generous negative space beneath the artwork where a message will sit.
Composition: the motif centred in the upper two thirds. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "device-mockup",
    label: "Device mockup",
    group: "ui",
    description: "Realistic presentation frame of a device with its screen visible.",
    placeholder: "e.g. tablet on a desk, map app",
    direction: (subject) => `Create a realistic device presentation photograph of: ${subject}.
${PHOTOREAL}
Device: correct proportions and materials, screen lit at a believable brightness with a faint reflection that never obscures the content.
Setting: a real surface with a shallow depth of field, one or two honest props, soft natural light.
Camera: 50mm equivalent at a slight angle, verticals close to straight, focus on the screen plane. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  // ── Social (more) ───────────────────────────────────────────────────
  {
    id: "reels-cover",
    label: "Reels cover",
    group: "social",
    description: "Vertical video cover that stops the scroll in the first second.",
    placeholder: "e.g. recipe video cover, sauce in a pan",
    direction: (subject) => `Create a vertical short-video cover image of: ${subject}.
Impact: one unmistakable focal point with strong colour contrast, readable as a thumbnail the size of a thumbnail.
Composition: subject in the upper-middle third, the lower quarter kept visually quiet because platform controls sit there. ${TALL_SAFE}
Style: saturated but not garish, crisp edges, clear separation between subject and background. ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1080, height: 1920 },
  },
  {
    id: "carousel-slide",
    label: "Carousel page",
    group: "social",
    description: "Consistent square design for a multi-page post.",
    placeholder: "e.g. page of a tips series, pastel background",
    direction: (subject) => `Create a square carousel slide background of: ${subject}.
System: designed as one of several — a consistent background field, a clear zone in the middle for a headline, an accent shape that could shift position across slides.
Style: clean and modern with a limited palette, low visual noise so overlaid text stays readable.
Composition: nothing important within eight percent of any edge. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1080, height: 1080 },
  },
  {
    id: "quote-card",
    label: "Quote card",
    group: "social",
    description: "Calm background for quote shares.",
    placeholder: "e.g. misty mountain silhouette, soft gradient",
    direction: (subject) => `Create a calm quote-card background of: ${subject}.
Purpose: text will be laid over the centre, so the middle sixty percent stays low in contrast and detail while the edges carry the interest.
Style: soft gradients, atmospheric depth, a muted palette, gentle grain.
Discipline: no busy pattern, no hotspot, no strong focal object competing with the words. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1080, height: 1080 },
  },
  {
    id: "banner-ad",
    label: "Ad banner",
    group: "social",
    description: "Horizontal banner backdrop for a display ad network.",
    placeholder: "e.g. sale campaign background, vivid orange",
    direction: (subject) => `Create a display-advertising banner background of: ${subject}.
Layout: a strong colour field with the right half quiet for a headline and a call to action, the visual interest weighted to the left.
Style: bold, high contrast, immediately legible at small sizes, one accent that could carry a button.
Discipline: no text, no fake button, no logo. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1200, height: 628 },
  },
  // ── Game (more) ─────────────────────────────────────────────────────
  {
    id: "skill-icon",
    label: "Skill icon",
    group: "game",
    description: "Circular skill icon for a skill tree.",
    placeholder: "e.g. ice magic, crystal burst",
    direction: (subject) => `Create a game skill icon depicting: ${subject}.
Form: a single bold symbol inside an implied circular safe area, heavy silhouette that stays legible at 48 pixels.
Style: painted fantasy game art with rim light, saturated core glow and a dark base so it reads on any UI panel.
Discipline: one motif, no frame, no border ring, no text, no scene. ${SQUARE_SAFE}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "loot-crate",
    label: "Chest and reward",
    group: "game",
    description: "Opening chest, loot presentation.",
    placeholder: "e.g. legendary chest with a golden glow",
    direction: (subject) => `Create a game loot container of: ${subject}.
Presentation: three-quarter hero angle, the container slightly open with light escaping from inside, rarity communicated by the glow colour and the amount of ornament.
Style: stylised game art with clear material separation between wood, metal and gem, strong rim light, heavy silhouette.
Discipline: the object only, no environment, no floor, no text. ${SQUARE_SAFE}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "game-ui-panel",
    label: "Game UI panel",
    group: "game",
    description: "Ornate frame for inventory and menus.",
    placeholder: "e.g. fantasy wood and brass inventory panel",
    direction: (subject) => `Create a game interface panel frame of: ${subject}.
Structure: an ornate border with corner pieces and a plain interior field left deliberately empty for content.
Style: consistent material story — carved wood, hammered metal, worn leather — with painted highlights and believable wear at the edges.
Discipline: the frame only, the interior stays flat and unadorned, no text, no buttons, no icons inside. ${WIDE_SAFE}`,
    background: "transparent",
    quality: "high",
    output: { width: 1600, height: 1000 },
  },
  {
    id: "concept-art",
    label: "Concept art",
    group: "game",
    description: "Wide concept scene that sets the atmosphere.",
    placeholder: "e.g. corridor of an abandoned space station",
    direction: (subject) => `Create a cinematic concept art painting of: ${subject}.
Craft: strong value structure first — clear foreground, midground and background separation with atmospheric perspective doing the depth work.
Light: one dominant source motivating every shadow, bounce colour in the shadow side, volumetric haze where the beam cuts through.
Scale: a human-sized element included so the viewer can read the size of everything else.
Style: painterly with confident brush economy, detail concentrated at the focal point and dissolving toward the edges. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  // ── Character (more) ────────────────────────────────────────────────
  {
    id: "character-sheet",
    label: "Character sheet",
    group: "character",
    description: "Front-view reference of the same character.",
    placeholder: "e.g. steampunk explorer, leather jacket and goggles",
    direction: (subject) => `Create a character reference illustration of: ${subject}.
View: a single clean front-facing full-body pose, arms slightly away from the torso so the silhouette reads, feet flat and weight even.
Design: costume, props and colour palette fully resolved and internally consistent; every element could be described in words from this one view.
Style: clean line work with flat-to-soft shading, neutral even lighting that shows the design rather than dramatising it.
Discipline: one figure only, no turnaround, no multiple poses, no background scene. ${TALL_SAFE} ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1536 },
  },
  {
    id: "portrait-illustration",
    label: "Portrait illustration",
    group: "character",
    description: "Not a photo; a portrait with a hand-drawn feel.",
    placeholder: "e.g. red-haired woman, warm tones",
    direction: (subject) => `Create a hand-drawn portrait illustration of: ${subject}.
Craft: visible drawing decisions — deliberate line weight, hatching or brush direction that follows the form, colour applied in planes rather than blended to nothing.
Light: a single clear direction with warm and cool shadow separation.
Framing: head and shoulders, three-quarter turn, eyes as the focal point.
Discipline: illustration, explicitly not photographic. ${TALL_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1280 },
  },
  {
    id: "avatar-cartoon",
    label: "Cartoon avatar",
    group: "character",
    description: "Cute caricature portrait for a profile photo.",
    placeholder: "e.g. young person with glasses, blue hoodie",
    direction: (subject) => `Create a friendly cartoon avatar of: ${subject}.
Style: clean vector cartoon with bold shapes, simplified features, a limited flat palette and soft cel shading.
Framing: head and upper shoulders centred, generous margin so a circular crop never clips the head or ears.
Discipline: one character, no scene, no props beyond what the description names. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  // ── Art style (more) ────────────────────────────────────────────────
  {
    id: "impressionist",
    label: "Impressionist",
    group: "art",
    description: "Broken brush strokes, a painting chasing light.",
    placeholder: "e.g. poppy field, midday sun",
    direction: (subject) => `Create an impressionist oil painting of: ${subject}.
Technique: broken colour applied in separate visible strokes that mix in the eye rather than on the palette, thick impasto catching light at the highlights.
Subject treatment: the light is the subject; edges dissolve, detail is suggested rather than described.
Palette: complementary shadows — violets and blues in the shade against warm sunlit passages, no black.
Surface: visible canvas weave through thinner passages. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1067 },
  },
  {
    id: "ukiyo-e",
    label: "Ukiyo-e",
    group: "art",
    description: "Japanese woodblock print aesthetic.",
    placeholder: "e.g. wave and a mountain in the distance",
    direction: (subject) => `Create a Japanese woodblock print of: ${subject}.
Technique: flat colour areas separated by confident key lines, visible registration of separately printed blocks, subtle bokashi gradients at the sky and water.
Composition: strong diagonal or asymmetric arrangement, bold negative space, foreground element cropped by the frame edge.
Palette: limited traditional pigments — indigo, ochre, vermilion, off-white paper tone showing through.
Surface: the texture of hand-made paper. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1067 },
  },
  {
    id: "charcoal",
    label: "Charcoal drawing",
    group: "art",
    description: "High-contrast, textured charcoal drawing.",
    placeholder: "e.g. face of an old man",
    direction: (subject) => `Create a charcoal drawing of: ${subject}.
Medium: compressed and vine charcoal on toothy paper — deep velvety blacks, smudged mid tones worked with a finger, highlights lifted out with an eraser.
Marks: the drawing process stays visible; construction lines survive, edges are found and lost.
Tone: strong value contrast with the paper's own tone acting as the middle value.
Discipline: monochrome only, no colour, no digital smoothness. ${TALL_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1280 },
  },
  {
    id: "vector-flat",
    label: "Flat vector",
    group: "art",
    description: "Modern, shadowless, geometric vector style.",
    placeholder: "e.g. person working remotely with a laptop",
    direction: (subject) => `Create a flat vector illustration of: ${subject}.
Style: geometric shapes with clean edges, no gradients beyond a single subtle tonal step, no outlines unless they are part of the system, consistent corner radius throughout.
Palette: four to six colours used with discipline, one accent carrying the emphasis.
Composition: balanced with generous whitespace, shapes aligned to an implied grid. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1600, height: 1000 },
  },
  {
    id: "collage",
    label: "Collage",
    group: "art",
    description: "Cut paper and mixed-media collage.",
    placeholder: "e.g. collage mixing city and nature",
    direction: (subject) => `Create a mixed-media paper collage of: ${subject}.
Technique: torn and cut paper with visible fibrous edges, layers casting small real shadows on each other, halftone dots and newsprint texture in some pieces.
Composition: deliberate imbalance, overlapping planes, a few hand-drawn marks tying elements together.
Palette: aged paper tones with two or three saturated accents.
Surface: the whole thing reads as physical, photographed slightly from above. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  // ── Print (more) ────────────────────────────────────────────────────
  {
    id: "flyer",
    label: "Flyer background",
    group: "print",
    description: "Vertical background design for an A5 flyer.",
    placeholder: "e.g. summer festival background, vivid gradient",
    direction: (subject) => `Create an A5 flyer background design of: ${subject}.
Layout: a strong visual field with a clear quiet zone in the middle third for headline and details, interest concentrated top and bottom.
Style: bold and printable — saturated but within a realistic ink gamut, no fine detail that would clog at 300 dpi.
Safety: nothing important within eight millimetres of any trim edge. ${TALL_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1240, height: 1754 },
  },
  {
    id: "billboard",
    label: "Billboard",
    group: "print",
    description: "Very wide outdoor image to be read from a distance.",
    placeholder: "e.g. minimal product silhouette, solid colour background",
    direction: (subject) => `Create an outdoor billboard visual of: ${subject}.
Scale logic: designed to be read in three seconds from a moving car — one idea, one focal object, enormous contrast, no fine detail whatsoever.
Composition: the subject occupies one side, the other side left as clean field for a headline that will be added later.
Style: flat bold colour, simplified forms, no gradients that would band at print scale. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1920, height: 720 },
  },
  {
    id: "packaging-box",
    label: "Box design",
    group: "print",
    description: "Surface pattern and layout for a product box.",
    placeholder: "e.g. coffee package surface, mountain pattern",
    direction: (subject) => `Create a packaging surface design of: ${subject}.
Design: a flat artwork panel intended to be printed and folded — pattern or illustration that continues logically across the panel with a clear area reserved for product information.
Style: print-ready flat colour with a limited palette, motifs that survive being cut by fold lines.
Discipline: no box mockup, no perspective, no 3D rendering — the flat artwork only. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "sticker-sheet",
    label: "Sticker sheet",
    group: "print",
    description: "Multi-sticker layout with cut lines.",
    placeholder: "e.g. camping-themed stickers, tent and fire",
    direction: (subject) => `Create a sticker sheet layout of: ${subject}.
Layout: six to ten separate motifs arranged on a grid with even gaps, each one self-contained with a thick white cut border.
Style: bold flat illustration with heavy outlines, saturated palette, readable at two centimetres.
Discipline: motifs never touch or overlap, the sheet background stays plain. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  // ── Education (more) ────────────────────────────────────────────────
  {
    id: "process-diagram",
    label: "Process diagram",
    group: "education",
    description: "Plain flow image that explains steps with arrows.",
    placeholder: "e.g. four stages from seed to harvest",
    direction: (subject) => `Create a clean process diagram illustrating: ${subject}.
Structure: distinct stages arranged left to right with clear connective arrows, each stage represented by one simple pictogram of equal visual weight.
Style: flat vector, consistent stroke weight, a two-colour system where the accent marks progression.
Space: a caption band left empty beneath each stage. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "chart-illustration",
    label: "Chart illustration",
    group: "education",
    description: "Stylised data visualisation for presentations.",
    placeholder: "e.g. rising bar chart, three categories",
    direction: (subject) => `Create a stylised data visualisation of: ${subject}.
Form: clean geometric chart forms with plausible proportions, restrained grid lines, a coherent series palette and clear separation between series.
Style: flat with subtle depth, generous margins, axis lines implied rather than heavy.
Discipline: no numbers, no labels, no legend text — the shapes only. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  {
    id: "timeline",
    label: "Timeline",
    group: "education",
    description: "Horizontal timeline that lays out periods in order.",
    placeholder: "e.g. milestones of the space race",
    direction: (subject) => `Create a horizontal timeline illustration of: ${subject}.
Structure: a single spine running across the frame with evenly spaced markers, alternating above and below, each marked by one simple icon.
Style: flat vector, one accent colour marking the spine, consistent icon weight and size.
Space: room left beside each marker for a short caption. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "transparent",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  // ── Event (more) ────────────────────────────────────────────────────
  {
    id: "wedding",
    label: "Wedding",
    group: "event",
    description: "Elegant, romantic wedding image.",
    placeholder: "e.g. ceremony area set up in an olive grove",
    direction: (subject) => `Create an elegant wedding photograph of: ${subject}.
${PHOTOREAL}
Light: late afternoon warmth with soft backlight through foliage or fabric, gentle haze, highlights allowed to bloom slightly.
Palette: muted and romantic — creams, sage, dusty rose — colour restrained rather than saturated.
Detail: real flowers with imperfect petals, fabric with genuine drape, glassware catching the low sun.
Camera: 50mm equivalent, shallow depth, composition with air around the subject. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 1067 },
  },
  {
    id: "birthday",
    label: "Birthday",
    group: "event",
    description: "Cheerful celebration scene or backdrop.",
    placeholder: "e.g. table with a cake, colourful balloons",
    direction: (subject) => `Create a joyful celebration image of: ${subject}.
Mood: warm and busy in a good way — confetti caught mid fall, candle light on faces, colour used generously.
Light: mixed warm practicals with a soft key, highlights on foil and glass, honest shadow.
Detail: real party materials — paper that creases, icing that was piped by hand, balloons with visible seams. ${SQUARE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1024, height: 1024 },
  },
  {
    id: "conference",
    label: "Conference",
    group: "event",
    description: "Event frame with stage, screen and crowd.",
    placeholder: "e.g. speaker on stage, blue stage lighting",
    direction: (subject) => `Create a professional conference photograph of: ${subject}.
${PHOTOREAL}
Light: stage lighting doing the work — coloured wash on the backdrop, a hard key on the speaker, the audience falling into silhouette with a few faces catching spill.
Atmosphere: a little haze so the beams read, screen content glowing at a believable brightness.
Camera: 70mm equivalent from the audience, slightly low, shallow depth isolating the stage. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 900 },
  },
  // ── Content (more) ──────────────────────────────────────────────────
  {
    id: "wallpaper",
    label: "Wallpaper",
    group: "content",
    description: "Wide atmospheric image for desktop and phone.",
    placeholder: "e.g. layered mountain silhouette, purple twilight",
    direction: (subject) => `Create a desktop wallpaper of: ${subject}.
Composition: layered depth with a calm focal area away from the centre, the middle kept clear enough that icons remain legible.
Style: atmospheric with a coherent limited palette, smooth gradients free of banding, fine grain to keep large flat areas alive.
Detail: sharp where it matters, soft everywhere else, no clutter. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1920, height: 1080 },
  },
  {
    id: "newsletter-header",
    label: "Newsletter header",
    group: "content",
    description: "Thin horizontal header image for an email newsletter.",
    placeholder: "e.g. morning coffee theme, warm tones",
    direction: (subject) => `Create a slim newsletter header image of: ${subject}.
Proportion: very wide and short, so the composition works as a horizontal band rather than a scene squeezed into one.
Style: light and welcoming, a restrained palette that will sit above body text without shouting, soft edges.
Composition: a repeating or symmetrical arrangement that survives being cropped at either end. ${WIDE_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "high",
    output: { width: 1600, height: 400 },
  },
  {
    id: "infographic-bg",
    label: "Infographic background",
    group: "content",
    description: "Calm vertical backdrop for an infographic.",
    placeholder: "e.g. light blue geometric background",
    direction: (subject) => `Create a tall infographic background of: ${subject}.
Purpose: content will be layered over the whole surface, so contrast stays low and even from top to bottom with no hotspot.
Style: subtle geometric structure or gradient field, a light palette, decorative elements confined to the margins.
Discipline: nothing in the centre column that would fight text or charts. ${TALL_SAFE} ${NO_TEXT}`,
    background: "auto",
    quality: "medium",
    output: { width: 1080, height: 1920 },
  },
];

export const DEFAULT_PRESET = "free";

export const PRESET_IDS = IMAGE_PRESETS.map((preset) => preset.id);

export function findPreset(id: unknown): ImagePreset {
  return (
    IMAGE_PRESETS.find((preset) => preset.id === id) ??
    IMAGE_PRESETS.find((preset) => preset.id === DEFAULT_PRESET)!
  );
}

export function presetsInGroup(group: PresetGroup): ImagePreset[] {
  return IMAGE_PRESETS.filter((preset) => preset.group === group);
}

/** Finds presets by label or description, for the picker's search box. */
export function searchPresets(term: string): ImagePreset[] {
  const needle = term.trim().toLowerCase();
  if (!needle) return [];
  return IMAGE_PRESETS.filter((preset) =>
    `${preset.label} ${preset.description} ${preset.placeholder}`
      .toLowerCase()
      .includes(needle));
}

/** Applies a preset's art direction to what the user typed. */
export function directPrompt(presetId: unknown, prompt: string): string {
  return findPreset(presetId).direction(prompt.trim());
}

/**
 * Words that mean the user wants lettering in the picture.
 *
 * Nearly every preset forbids text, because a stray caption ruins a logo or a
 * hero image. But "write congratulations underneath" (Turkish: "altına
 * tebrikler yaz") is a direct instruction, and the ban would quietly win — the
 * model returns the same picture, untouched.
 *
 * Turkish and English words are both recognised.
 */
const TEXT_INTENT = [
  "yazı", "yazi", "yaz ", "yazsın", "yazsin", "yazacak", "yazılsın", "yazilsin",
  "metin", "başlık", "baslik", "slogan", "altyazı", "altyazi", "alt yazı",
  "tebrikler", "isim yaz", "isim ekle", "harf",
  "text", "lettering", "title", "headline", "caption", "typography", "wording",
  "write ", "tagline", "subtitle", "congratulations", "letters",
];

export function wantsText(prompt: string): boolean {
  if (/["“”«»]/.test(prompt)) return true;
  const value = ` ${prompt.toLowerCase()} `;
  return TEXT_INTENT.some((needle) => value.includes(needle));
}

/** Lifts the preset's ban when the user asked for words on purpose. */
export const TEXT_DIRECTION =
  "TEXT OVERRIDE — the user has explicitly asked for wording inside the image, " +
  "so ignore every earlier instruction that forbids text, lettering, titles or captions. " +
  "Set only the words meant to appear in the picture: if wording is quoted, use exactly " +
  "what is inside the quotes, and never typeset the instruction itself — words such as " +
  "\"yaz\", \"ekle\", \"altına\", \"add\" or \"write\" describe the task and must not appear. " +
  "Spell the wording correctly, in clean legible typography that suits the design, evenly " +
  "kerned, sized to fit its space and integrated into the composition rather than pasted on " +
  "top. Add no words beyond those asked for.";
