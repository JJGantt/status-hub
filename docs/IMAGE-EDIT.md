# Image edit (`/image-edit`)

Pick a photo, drag a box on it, type a change. Only the box goes to the image model; what comes back is put in the
box's place by code, and every pixel outside the box stays the photo's own. Opened from the phone's Utilities sheet or
at `https://jared-status-hub.fly.dev/image-edit` in any browser signed in to the hub.

It has nothing to do with the picture frame (non-local-frame): no shared code, table, bucket or folder, and nothing
here is ever shown on or uploaded to a frame. The one thing in common is the ChatGPT plan's allowance
(§ What an edit costs).

## The path of an edit

1. **The page** (`public/imageedit.js`, `image-edit.html`) keeps the photo to itself, on a canvas at full size. That canvas is off
   screen (one that big is rescaled for every frame); what shows is a copy 2048 px long, or the
   photo itself once zoomed in past that, with each edit laid on it. On Apply
   its worker (step 5) cuts out the box and scales it to 1536 px on its long side, and the page posts it with the words to
   `POST /api/image-edit`. The scaling holds whichever thread does it, about 50 ms on a slow machine, so it stays off the page's.
2. **The hub** (`server/routes/imageedit.js`) stores the part in the private `image-edits` bucket as `<id>-in.jpg`
   and writes a `home_requests` row, kind `image_edit`, with the same id.
3. **The Mac** (data-layer `src/imageEdit.ts`, in the home agent) runs Codex's image tool on it (the API while the plan is
   used up, § What an edit costs) and stores
   `<id>-out.png`. 23 and 28 seconds in the first two tries. One edit runs at a time.
4. The row's end reaches the hub by realtime, and the page through its event stream
   (`GET /api/image-edit/:id/events`). A stream the phone cut reconnects and is answered from the row.
5. **The page** fetches the picture and a worker (`public/patchworker.js`, `patch.js`) decodes it, scales it to the box and
   works it into place, so the page only draws the result. The worker also keeps
   a copy of the photo and encodes the file to save, which on the page itself would freeze it for a third of a second.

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
- **The seam**: the edit fades into the original over the last 4% inside the box, 3 to 60 px, except where the box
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

**While the plan is used up, an edit is made by OpenAI's API instead, on Jared's API credits** (data-layer `imageEdit.ts`
`viaApi`: `gpt-image-2.6-sunburst`, high quality, about 5 cents by OpenAI's price table). Codex is asked first every time, so
nothing is paid for while the plan can do it, and only its limit leads there: a refusal or a broken Codex does not. This
is for this page only; the frame's pictures wait for the plan. The key is `~/.config/openai-api-key` on the Mac; credits are
added at https://platform.openai.com/settings/organization/billing/.

## When it does not work

| shown | why |
|---|---|
| `Mac offline` | the Mac did not take the request in 15 s: asleep or away. The request is withdrawn, so it does not run later |
| `Image limit · 5:01 PM · No API credits` | the plan is used up until then, and there are no API credits to make it with |
| `Image limit · 5:01 PM` | the plan is used up until then, and the API failed as well, which is reported |
| `Refused · Request · sexual` | OpenAI's safety system blocked what was sent (the box and the words), and its category for why |
| `Refused · Result · other` | it blocked the picture the model had drawn. The same edit asked again often goes through |
| `Failed · …` | anything else, reported to the ops responder by whichever part failed. When Codex answered in words instead of making a picture, its words follow |

The stage and the category are all a refusal carries: OpenAI's sentence with it is always the same one, so it is left out
(data-layer `imageEdit.ts` `refusal`), and `other` is a common category.

Only the Mac can make an edit: the Pi's Codex is signed in to a free ChatGPT account, which has no image tool.
data-layer README § The home-network jobs says how to give the Pi one.

## Tests

`test/patch.test.js` (the pixel work), `test/imageedit.test.js` (the route, against a table and bucket in memory),
`test/imageeditpage.test.js` (the page by touch in headless Chrome with a 12-megapixel photo: only the box is sent,
nothing outside it changes, every control answers in 100 ms, the saved file has every pixel). The model's own run is
data-layer `test/imageEdit.test.mjs`.

A failure seen only on GitHub's runner can be reproduced here: the page test in a `node:20-bookworm` container with
`chromium` installed, `docker run --cpus 2 --shm-size 1g`, with `public/dist` built on the Mac and `build.js` emptied
(its esbuild is the Mac's).
