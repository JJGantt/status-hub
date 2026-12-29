# Image edit (`/image-edit`)

Pick a photo, drag boxes on it or draw round things with the lasso, type a change. Only those parts go to the image
model, with any reference photos added; what comes back is put in its place by code, and every pixel outside stays the
photo's own. Opened from the phone's Utilities sheet or
at `https://jared-status-hub.fly.dev/image-edit` in any browser signed in to the hub.

It has nothing to do with the picture frame (non-local-frame): no shared code, table, bucket or folder, and nothing
here is ever shown on or uploaded to a frame. The one thing in common is the ChatGPT plan's allowance
(§ What an edit costs).

## Several parts, reference photos and the lasso

**Several parts**: a drag that starts outside what is already marked marks another part, up to six, and the × at a part's
corner removes it. With more than one, each shows its number, so the words can say "make part 2 darker". They go as one
edit: `layout` (`public/patch.js`) puts them on one white sheet, all at one scale, in order left to right and then top to
bottom, and each is cut out of the answer and worked into its own place. They are not sent as one picture of the stretch
between them, because two small parts far apart would each be a few dozen pixels of the answer. The more parts, the
fewer of the answer's 1.5 megapixels each gets. Parts that overlap are put in one over the other. One Undo takes back the
whole edit.

**Reference photos**: the button beside the words adds up to four, each shown as a thumbnail with its number, so the
words can say "use the lamp from reference image 1". A number stays with its photo when another is removed, and the
photos stay for the next edit until removed. A tap on a thumbnail puts that photo on the stage, where parts of it can be
marked the same way; the first thumbnail is the photo itself, to go back. A reference with parts marked is sent as those
parts only (one picture, a sheet when there are several), and one with none is sent whole, at most 1536 px long;
`imagePrompt` (`server/lib/imageapi.js`) tells the model which attached picture is which number and that only the first
is edited.

**The lasso** (the dashed loop in the header) switches a finger from drawing a box to drawing a line round something,
closed by itself on lifting; a drag inside it moves it. Boxes and lassos can be mixed. What is sent is the smallest box
round the line with everything outside the line white, and the prompt says so and asks for the outline to stay where it is. Only pixels inside the line
change.

**Blacking out**: the black square in the header switches what a finger draws from a part to send to a cover, a box or a
lasso as set beside it. What is under a cover is solid black in what is sent, on the photo or on a reference, and the
prompt says it is there on purpose. While it is on, a drag takes hold of covers only, and while it is off, of parts only, so a
cover can be drawn on top of a part. With covers and no part marked, the whole photo is sent. In the answer, a cover
that is still black (85% of it: `leftBlack`, `public/patch.js`) gets the photo's own pixels back, and one the model filled
in is kept as part of the edit. Sending a whole photo replaces all of it with an answer of about 1.5 megapixels, so
a large photo comes back softer everywhere but under the covers.

## The path of an edit

1. **The page** (`public/imageedit.js`, `image-edit.html`) keeps the photo to itself, on a canvas at full size. That canvas is off
   screen (one that big is rescaled for every frame); what shows is a copy 2048 px long, or the
   photo itself once zoomed in past that, with each edit laid on it. On Apply
   its worker (step 5) cuts out the box and scales it to 1536 px on its long side, and the page posts it with the words to
   `POST /api/image-edit`. The scaling holds whichever thread does it, about 50 ms on a slow machine, so it stays off the page's.
2. **The hub** (`server/routes/imageedit.js`) stores the part in the private `image-edits` bucket as `<id>-in.jpg`
   and the references as `<id>-ref<n>.jpg`, and writes a `home_requests` row, kind `image_edit`, with the same id and the
   whole prompt.
3. **The Mac** (data-layer `src/imageEdit.ts`, in the home agent) runs Codex's image tool on them and stores
   `<id>-out.png`. With the plan used up or the Mac away, the hub makes it by OpenAI's API instead (§ What an edit costs). 23 and 28 seconds in the first two tries. One edit runs at a time.
4. The row's end reaches the hub by realtime, and the page through its event stream
   (`GET /api/image-edit/:id/events`). A stream the phone cut reconnects and is answered from the row.
5. **The page** fetches the picture and a worker (`public/patchworker.js`, `patch.js`) decodes it, scales it to the box and
   works it into place, so the page only shows the result. Each part comes back
   twice: its pixels, for the full-size photo, and a picture file (`picture`: PNG, or JPEG over 2 megapixels, which a PNG
   takes seconds for), which is what shows. What shows must be an `<img>`, never a canvas: Chrome copies every canvas on screen,
   whole and on the page's thread, for each frame that changes, so a whole photo in one holds the page (143 ms on GitHub's
   runner), and cutting it into several canvases does not help, because all of them are copied. The worker also keeps
   a copy of the photo and encodes the file to save, which on the page itself would freeze it for a third of a second.
   The page fills its own canvas and hands the worker the same pixels a strip at a time (`put`): copying a whole photo in
   one go (48 MB at 12 megapixels) holds the page over 50 ms on a slow machine. So whatever reads the worker's copy (a cut, a patch, the
   file to save) is asked for through `workOnPhoto`, which waits for the last strip; without it a Save just after an Undo holds half of each.

Pictures in the bucket are deleted once a day old, when the next edit is asked for.

## Putting it back (`public/patch.js`)

Each step answers something the image model does:

- **Size**: it answers with about 1.5 megapixels in the shape it was sent (1536x1188 came back 1426x1103), so the
  answer is scaled to the box. A box much larger than that (about 1400 px across) comes back softer than the photo around it.
- **Shape**: past 3:1 it adds white bands to make 3:1 (1536x473 came back 2172x724). A longer box is sent centred in a
  2.9:1 picture, the rest filled with the box mirrored, and that part is cut off the answer. `resultBox` also finds the
  box in an answer that had bands added anyway.
- **Drift**: `align` compares edges at a reduced size and undoes a scale or shift, only when that fits clearly better than
  leaving it. Both first tries came back exactly in place.
- **Colour**: `colourShift` takes off a slight even cast, read round the rim (up to 14 levels; 3 to 7 were seen). A
  larger one is taken to be the edit he asked for.
- **The seam**: the edit fades into the original over the last 4% inside the box or the lasso's line (`depthOf`), 3 to
  60 px, except where it
  lies on the photo's own edge. Whatever is to change has to be wholly inside the box: a thing the box cuts through is
  changed on one side of the line only.

The canvas uses the photo's own colour space (Display P3 for an iPhone photo), because converting moves pixels
outside the box. Save writes a PNG for the same reason; the photo's date and place are not carried into it. A photo
past what the phone's canvas can hold is scaled down to 16.7 megapixels.

The photo is only in the page, so the page holds off the reload a deploy asks for (`holdReload`) once one is open.

## What an edit costs

Normally no money: it runs on the ChatGPT Plus plan the Mac's Codex is signed in to. That plan has two limits, both on
all Codex use rather than on images alone: a 5-hour window, which starts at the first use after the last one ended, and
a weekly one. The frame's pictures (non-local-frame, on the rented Mac) draw on the same two, and one batch can use up a
window by itself: on 2026-12-28, 108 runs took the 5-hour one from 1% to 100% between 12:01 and 12:36 PM. What is left, read
without using any: `codex app-server`, `account/rateLimits/read`.

**When the plan is used up or the Mac is away, the hub makes the edit by OpenAI's API**, on Jared's API credits
(`server/lib/imageapi.js`, called from `routes/imageedit.js` `byApi`: `gpt-image-2.6-sunburst`, high quality, about 5 cents by
OpenAI's price table, a little more with references). The plan is asked first every time, so nothing is paid for while it can
do it, and a refusal or a broken Codex does not lead there. This is for this page only; the frame's pictures wait for the
plan. The key is the hub's own `OPENAI_API_KEY` on Fly, whose account is the one at
https://platform.openai.com/settings/organization/billing/ signed in as him; `~/.config/openai-api-key` on the Mac belongs
to a different OpenAI organization with a balance of its own.

## When it does not work

| shown | why |
|---|---|
| `Mac offline` | the Mac did not take the request in 15 s, asleep or away, and the API could not make it either (`No API credits` follows, or the failure is reported). The request is withdrawn, so it does not run later |
| `Image limit · 5:01 PM · No API credits` | the plan is used up until then, and there are no API credits to make it with |
| `Image limit · 5:01 PM` | the plan is used up until then, and the API failed as well, which is reported |
| `Refused · Request · sexual` | OpenAI's safety system blocked what was sent (the box and the words), and its category for why |
| `Refused · Result · other` | it blocked the picture the model had drawn. The same edit asked again often goes through |
| `Failed · …` | anything else, reported to the ops responder by whichever part failed. When Codex answered in words instead of making a picture, its words follow |

The stage and the category are all a refusal carries: OpenAI's sentence with it is always the same one, so it is left out
(data-layer `imageEdit.ts` `refusal`), and `other` is a common category.

Only the Mac can make an edit on the plan: the Pi's Codex is signed in to a free ChatGPT account, which has no image tool.
data-layer README § The home-network jobs says how to give the Pi one.

## Tests

`test/patch.test.js` (the pixel work), `test/imageedit.test.js` (the route, against a table and bucket in memory),
`test/imageeditpage.test.js` (the page by touch in headless Chrome with a 12-megapixel photo: only the box is sent,
nothing outside it or the lasso's line changes, several parts each change in their own place, covers go black and come back as the photo, references go under their numbers, every control answers in 100 ms, the saved file has every pixel). The model's own run is
data-layer `test/imageEdit.test.mjs`.

A failure seen only on GitHub's runner can be reproduced here: the page test in a `node:20-bookworm` container with
`chromium` installed, `docker run --cpus 2 --shm-size 1g`, with `public/dist` built on the Mac and `build.js` emptied
(its esbuild is the Mac's). `Emulation.setCPUThrottlingRate` 3 in it is about that runner's speed.
Afterwards `docker rmi` that image and `docker desktop stop`: Docker otherwise stays running on a Mac short of memory and disk.

What holds the page's thread is measured by `holding` (`test/phonepage.js`), a Chrome trace: a failure names each task over 50 ms
and the longest work inside it, the browser's own included, which no timing of the page's calls shows.
