const commands: Record<string, string> = {
  '⁡': '', '⁢': '', '⁣': ',', '⁤': '+', '−': '-', '√': '\\sqrt ', '∏': '\\prod ', '∮': '\\oint ', '∬': '\\iint ', '∭': '\\iiint ',
  '∉': '\\notin ', '⊆': '\\subseteq ', '⊇': '\\supseteq ', '⊂': '\\subset ', '⊃': '\\supset ', '⊕': '\\oplus ', '⊗': '\\otimes ',
  '⇒': '\\Rightarrow ', '⇔': '\\Leftrightarrow ', '←': '\\leftarrow ', '↔': '\\leftrightarrow ', '↦': '\\mapsto ', '⇐': '\\Leftarrow ',
  '∧': '\\land ', '∨': '\\lor ', '∀': '\\forall ', '∃': '\\exists ', '∅': '\\emptyset ', '∪': '\\cup ', '∩': '\\cap ', '∝': '\\propto ',
  '≡': '\\equiv ', '∼': '\\sim ', '∓': '\\mp ', '…': '\\ldots ', '⋯': '\\cdots ', '⟨': '\\langle ', '⟩': '\\rangle ',
  'ζ': '\\zeta ', 'η': '\\eta ', 'ι': '\\iota ', 'κ': '\\kappa ', 'ν': '\\nu ', 'ξ': '\\xi ', 'τ': '\\tau ', 'υ': '\\upsilon ',
  'χ': '\\chi ', 'ψ': '\\psi ', 'Γ': '\\Gamma ', 'Θ': '\\Theta ', 'Λ': '\\Lambda ', 'Ξ': '\\Xi ', 'Π': '\\Pi ', 'Υ': '\\Upsilon ',
  'Φ': '\\Phi ', 'Ψ': '\\Psi ', '∥': '\\parallel ', '\\': '\\backslash ', '^': '\\hat{}', '~': '\\sim ',
  '×': '\\times ', '÷': '\\div ', '·': '\\cdot ', '⋅': '\\cdot ', '≈': '\\approx ', '≠': '\\ne ', '≤': '\\le ', '≥': '\\ge ',
  '→': '\\to ', '∞': '\\infty ', '∈': '\\in ', '∂': '\\partial ', '∇': '\\nabla ', '±': '\\pm ', '∑': '\\sum ', '∫': '\\int ',
  'α': '\\alpha ', 'β': '\\beta ', 'γ': '\\gamma ', 'δ': '\\delta ', 'ε': '\\epsilon ', 'θ': '\\theta ', 'λ': '\\lambda ',
  'μ': '\\mu ', 'π': '\\pi ', 'ρ': '\\rho ', 'σ': '\\sigma ', 'φ': '\\phi ', 'ω': '\\omega ', 'Δ': '\\Delta ', 'Σ': '\\Sigma ',
  'Ω': '\\Omega ', '∣': '|', '′': "'", '{': '\\{', '}': '\\}', '$': '\\$', '%': '\\%', '#': '\\#', '&': '\\&', '_': '\\_',
};

export const symbols = (text: string) => [...text.normalize('NFKC')].map((c) => commands[c] ?? c).join('');
