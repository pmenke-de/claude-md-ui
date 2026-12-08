---
title: "Opaque constructs"
tags: [a, b]
nested:
  key: value # comment
---

# Opaque constructs

<div class="note" markdown="1">
  Raw *html* block with   odd   spacing.
</div>

<!-- an html comment
spanning lines -->

Inline html: <kbd>Ctrl</kbd>+<kbd>C</kbd>, <span style="color: red">red</span>, a<br>break.

A footnote reference[^note] and another[^2].

[^note]: The footnote text with *emphasis*.
    Continued footnote line.

[^2]: Second footnote.

Obsidian links: [[Wiki Page]], [[Wiki Page#Heading]], [[Page|Alias]], embeds ![[image.png]] and ![[Note#Section|x]].

> [!note] Callout title
> Callout body with [[Link]] and **bold**.
> Second body line.

> [!warning]- Folded callout
> Body.

Reference links: [ref link][ref], [collapsed][], [shortcut] and ![ref image][img].

[ref]: https://example.com/ref "Ref title"
[collapsed]: ./collapsed.md
[shortcut]: <./short cut.md>
[img]: img/ref.png

Math-like text: $a_b$ and $$x^2$$ stay as written.

<details>
<summary>Summary</summary>

Markdown inside details.

</details>

Final paragraph with a trailing html comment <!-- inline comment -->.
