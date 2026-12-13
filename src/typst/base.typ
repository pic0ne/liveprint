#import "@preview/mitex:0.2.6": mitex, mi

#set document(title: none)
#show math.equation: set text(font: "New Computer Modern Math")

// A formula mitex rejected, or one not closed yet, as typed.
#let typed-math(code) = text(fill: luma(115), code)

// An image the preview can link. Laid out in a box or block, the image takes its own line, so the mark before it lands
// on its top-left corner and the one after it under its left edge. Its natural size is in a context of its own: one
// that also asked where it is would measure the image again whenever the text above it moved. No mark takes space.
#let linked-image(img) = {
  context [#metadata((size: measure(img)))<liveprint-image>]
  context [#metadata((at: here().position()))<liveprint-image>]
  img
  context [#metadata((at: here().position()))<liveprint-image>]
}

// A front matter date: a datetime in `format`, or the text as written.
#let date-text(date, format) = if type(date) == datetime { date.display(format) } else { date }

// The running header's text: the front matter's title, or its date when it has no title. None without either.
#let running-head(format) = if liveprint.title != none { liveprint.title } else { date-text(liveprint.date, format) }

// The front matter's title, authors and date, at the top of the document. Each theme sets its own; this one serves a
// prelude that sets none. `date` is a datetime, or the text as written.
#let title-block(title: none, authors: (), date: none) = block(width: 100%, below: 2em, {
  set par(first-line-indent: 0em, justify: false)
  if title != none { block(below: 0.8em, text(size: 1.8em, weight: "bold", title)) }
  if authors.len() > 0 { block(below: 0.5em, authors.join(", ", last: " and ")) }
  date-text(date, "[month repr:long] [day padding:none], [year]")
})

#show outline: it => block(below: 2em, it)

#let task(done, body) = {
  box(
    width: 0.72em,
    height: 0.72em,
    baseline: 0.06em,
    stroke: 0.55pt,
    inset: 0.16em,
    if done { box(width: 100%, height: 100%, fill: black) },
  )
  h(0.5em)
  body
}

#show table: set par(justify: false, first-line-indent: 0em)
#show quote.where(block: true): set par(first-line-indent: 0em)

// Avoid collisions when even a single token would overrun a cell. Keep grapheme clusters together.
#let fit-cell(space, body) = {
  show regex("\\S{4,}"): word => context {
    let width = measure(word).width
    if width <= space or space <= 0pt { word }
    else if width < space * 1.15 { box(scale(x: space / width * 100%, reflow: true, word)) }
    else {
      let letters = word.text.clusters()
      let count = calc.max(1, calc.floor(space / width * letters.len()))
      letters.chunks(count).map(part => {
        let line = part.join()
        let used = measure(line).width
        if used > space { box(scale(x: space / used * 100%, reflow: true, line)) } else { line }
      }).join(linebreak())
    }
  }
  body
}

// A rare long value can fit its final cell instead of reallocating the entire table's columns.
#let fit-outlier(body) = layout(area => fit-cell(area.width, body))

#let fit-table(samples, align: (), ..cells) = layout(area => context {
  let n = samples.len()
  let inset = if n < 7 { 4pt } else { 3pt }
  let room = calc.max(1pt, area.width - 2 * inset * n)
  let avg = room / n
  let floor = calc.min(8.5pt, text.size) / text.size
  // Protect single words first. Leave room for short amounts and cap the influence of a very long URL.
  let words = samples.map(((head, token, full)) => calc.max(
    1.75 * text.size, measure(text(weight: "bold", head)).width, measure(token).width,
  ) + 0.6pt)
  let minimum = words.map(word => calc.min(2.2 * avg, word))
  // Distribute leftover space among cells which benefit from less wrapping.
  let target = samples.zip(minimum).map(((sample, least)) => calc.max(least, measure(sample.last()).width + 0.6pt))
  let ratio = calc.clamp(room / minimum.sum(), floor, 1)
  let rest = room - minimum.sum() * ratio
  let widths = if rest >= 0pt {
    let growth = calc.min(1, rest / calc.max(0.1pt, (target.sum() - minimum.sum()) * ratio))
    minimum.zip(target).map(((least, best)) => least * ratio + (best - least) * ratio * growth)
  } else {
    minimum.map(x => x * (room / minimum.sum()))
  }
  set text(size: ratio * 1em, overhang: false)
  set par(leading: 0.48em, linebreaks: "simple")
  // Most rows need no per-cell measurement. Only install a wrapping rule in columns at risk of overflow.
  let wrap = words.zip(widths).map(((word, space)) => word * ratio > space + 0.1pt)
  let cells = if wrap.any(yes => yes) {
    cells.pos().enumerate().map(((i, body)) => {
      let j = calc.rem(i, n)
      if wrap.at(j) { fit-cell(widths.at(j), body) } else { body }
    })
  } else { cells.pos() }
  table(
    inset: (x: inset, y: 3pt), columns: widths.map(x => x + 2 * inset), align: align,
    table.hline(), table.header(..cells.slice(0, n)), table.hline(), ..cells.slice(n), table.hline(),
  )
})
