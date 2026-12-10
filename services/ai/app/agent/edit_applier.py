"""
Edit Applier for CodeSync Phase 5.
Replaces a named function/method in source code using tree-sitter AST ranges,
preserving surrounding code and formatting. Generates a unified diff.
Handles:
- Top-level and nested functions
- Decorated functions (Python)
- Methods inside classes
- Files with syntax errors (tree-sitter error recovery + regex fallback)
"""

import os
import re
import difflib
from dataclasses import dataclass
from typing import Optional, Tuple, Dict, Any
import tree_sitter_languages

from app.rag.chunker import _get_parser as _rag_parser
from app.agent.languages import FUNCTION_NODE_TYPES, normalize


def _get_parser(language: str):
    """Parser for the fix loop: the RAG chunker's for python/js/ts (unchanged), the plain
    tree-sitter grammar for the other AI languages (java, ruby, php, perl, lua, bash)."""
    lang = normalize(language)
    if lang in ("python", "javascript", "typescript"):
        return _rag_parser(lang)
    if lang in FUNCTION_NODE_TYPES:
        return tree_sitter_languages.get_parser(lang), lang
    return None, lang


_LUA_TOKEN = re.compile(
    r"--\[(=*)\[.*?\]\1\]"          # long comment
    r"|--[^\n]*"                    # line comment
    r"|\[(=*)\[.*?\]\2\]"           # long string
    r"|\"(?:\\.|[^\"\\\n])*\""      # "string"
    r"|'(?:\\.|[^'\\\n])*'"         # 'string'
    r"|\b(function|if|do|repeat|end|until)\b",
    re.S,
)


def _lua_function_range(content: str, function_name: str):
    """
    Lua without tree-sitter: the bundled Lua grammar gives nondeterministic error trees
    (some parses fail on valid code), so blocks are matched by keyword instead.
    Openers: function, if, do (for/while bodies), repeat; closers: end, until.
    Strings and comments are skipped. Returns (start_byte, end_byte, start_line, end_line, text).
    """
    head = re.compile(
        rf"^[ \t]*(?:local[ \t]+)?function[ \t]+(?:[\w.]+[.:])?{re.escape(function_name)}[ \t]*\(",
        re.M,
    )
    m = head.search(content)
    if not m:
        return None
    start = m.start() + (len(m.group(0)) - len(m.group(0).lstrip(" \t")))
    depth = 0
    for tok in _LUA_TOKEN.finditer(content, start):
        word = tok.group(3)
        if not word:
            continue  # string or comment
        if word in ("function", "if", "do", "repeat"):
            depth += 1
        elif word in ("end", "until"):
            depth -= 1
            if depth == 0:
                end = tok.end()
                if word == "until":  # `until <expr>` runs to the end of the line
                    nl = content.find("\n", end)
                    end = len(content) if nl == -1 else nl
                text = content[start:end]
                prefix = content[:start]
                start_b = len(prefix.encode("utf-8"))
                return (start_b, start_b + len(text.encode("utf-8")),
                        prefix.count("\n") + 1, prefix.count("\n") + text.count("\n") + 1, text)
    return None


def _c_function_name(node) -> Optional[str]:
    """C/C++ function_definition: the name sits in the declarator chain, e.g.
    function_definition -> (pointer_/reference_declarator ->) function_declarator -> identifier
    (or qualified_identifier `Foo::bar`, field_identifier, destructor_name, operator_name)."""
    def inner(n):
        # reference_declarator has no "declarator" field: take its declarator child.
        nxt = n.child_by_field_name("declarator")
        if nxt is None:
            nxt = next((c for c in n.named_children if c.type.endswith("declarator")), None)
        return nxt

    decl = node.child_by_field_name("declarator")
    while decl is not None and decl.type != "function_declarator":
        decl = inner(decl)
    if decl is None:
        return None
    name = decl.child_by_field_name("declarator")
    return name.text.decode("utf-8") if name is not None else None


def _name_matches(found: str, wanted: str) -> bool:
    """Exact name, or the last part of a qualified one (Lua `M.div` / `M:div`, C++ `Foo::bar`)."""
    return found == wanted or re.split(r"[.:]", found)[-1] == wanted


@dataclass
class ApplyResult:
    patched_content: str
    diff_patch: str
    function_name: str
    original_code: str
    new_code: str
    start_line: int
    end_line: int
    start_byte: int
    end_byte: int


def find_function_range(
    content: str,
    function_name: str,
    language: str = "python",
) -> Tuple[int, int, int, int, str]:
    """
    Locate start_byte, end_byte, start_line, end_line, and original_code for function_name.
    Uses tree-sitter AST traversal; falls back to regex if tree-sitter does not match.
    Returns (start_byte, end_byte, start_line, end_line, original_code).
    Raises ValueError if function cannot be found.
    """
    content_bytes = content.encode("utf-8")
    parser, norm_lang = _get_parser(language)

    if norm_lang == "lua":
        found = _lua_function_range(content, function_name)
        if found:
            return found
        raise ValueError(f"Function '{function_name}' not found in source code")

    target_node = None
    target_orig_text = ""
    # C/C++: a qualified match (`Foo::bar` for "bar") is only used when no function has
    # exactly the requested name.
    c_qualified_match = None

    if parser:
        try:
            tree = parser.parse(content_bytes)
            root = tree.root_node

            def search_node(node):
                nonlocal target_node, c_qualified_match
                if target_node is not None:
                    return

                # Python decorated definition: check child function/class name
                if norm_lang == "python" and node.type == "decorated_definition":
                    for child in node.children:
                        if child.type in ("function_definition", "class_definition"):
                            name_child = child.child_by_field_name("name")
                            if name_child and name_child.text.decode("utf-8") == function_name:
                                target_node = node  # include decorators in replacement
                                return

                # Standard function / method definition (node types per language)
                if node.type in FUNCTION_NODE_TYPES.get(norm_lang, ("function_definition", "function_declaration", "method_definition")):
                    if norm_lang in ("c", "cpp"):
                        c_name = _c_function_name(node)
                        if c_name == function_name:
                            target_node = node
                            return
                        if c_name and c_qualified_match is None and _name_matches(c_name, function_name):
                            c_qualified_match = node
                    name_child = node.child_by_field_name("name")
                    if name_child and _name_matches(name_child.text.decode("utf-8"), function_name):
                        # If wrapped by decorated_definition, prefer outer
                        if node.parent and node.parent.type == "decorated_definition":
                            target_node = node.parent
                        else:
                            target_node = node
                        return

                # TypeScript / JS variable declarator with arrow function
                if norm_lang in ("javascript", "typescript") and node.type in ("variable_declarator", "lexical_declaration"):
                    name_child = node.child_by_field_name("name")
                    if name_child and name_child.text.decode("utf-8") == function_name:
                        target_node = node
                        return

                for c in node.children:
                    search_node(c)

            search_node(root)
            if target_node is None:
                target_node = c_qualified_match
        except Exception:
            target_node = None

    if target_node is not None:
        start_byte = target_node.start_byte
        end_byte = target_node.end_byte
        start_line = target_node.start_point[0] + 1
        end_line = target_node.end_point[0] + 1
        original_code = content_bytes[start_byte:end_byte].decode("utf-8", errors="replace")
        return start_byte, end_byte, start_line, end_line, original_code

    # Fallback: regex search if tree-sitter did not find it or file is severely broken
    lines = content.splitlines(keepends=True)
    fn_pattern = re.compile(rf"^\s*(def|async\s+def|function)\s+{re.escape(function_name)}\b")
    match_start_line = None
    for idx, line in enumerate(lines):
        if fn_pattern.search(line):
            match_start_line = idx
            break

    if match_start_line is not None:
        # Determine indentation of the function definition
        start_indent = len(lines[match_start_line]) - len(lines[match_start_line].lstrip())
        # Check for preceding decorator lines in Python
        actual_start_line = match_start_line
        if norm_lang == "python":
            while actual_start_line > 0 and lines[actual_start_line - 1].strip().startswith("@"):
                actual_start_line -= 1

        # Scan forward for function end (next line with indentation <= start_indent)
        end_idx = match_start_line + 1
        for i in range(match_start_line + 1, len(lines)):
            line = lines[i]
            if not line.strip():  # blank lines can be inside function
                continue
            curr_indent = len(line) - len(line.lstrip())
            if curr_indent <= start_indent:
                end_idx = i
                break
            end_idx = i + 1

        prefix = "".join(lines[:actual_start_line])
        matched_str = "".join(lines[actual_start_line:end_idx])
        start_byte = len(prefix.encode("utf-8"))
        end_byte = start_byte + len(matched_str.encode("utf-8"))
        start_line = actual_start_line + 1
        end_line = end_idx
        return start_byte, end_byte, start_line, end_line, matched_str.rstrip("\r\n")

    raise ValueError(f"Function '{function_name}' not found in source code")


def apply_function_edit(
    file_content: str,
    function_name: str,
    new_code: str,
    file_path: str = "main.py",
    language: str = "python",
) -> ApplyResult:
    """
    Replace function_name with new_code in file_content using tree-sitter AST ranges.
    Returns ApplyResult with patched_content and unified diff_patch.
    """
    clean_new_code = new_code.strip()
    start_byte, end_byte, start_line, end_line, orig_code = find_function_range(
        file_content, function_name, language
    )

    content_bytes = file_content.encode("utf-8")
    new_bytes = clean_new_code.encode("utf-8")

    # Reconstruct text replacing only the target byte span
    patched_bytes = content_bytes[:start_byte] + new_bytes + content_bytes[end_byte:]
    patched_content = patched_bytes.decode("utf-8", errors="replace")

    # Generate unified diff
    orig_lines = file_content.splitlines(keepends=True)
    patched_lines = patched_content.splitlines(keepends=True)

    diff = difflib.unified_diff(
        orig_lines,
        patched_lines,
        fromfile=f"a/{file_path}",
        tofile=f"b/{file_path}",
    )
    diff_patch = "".join(diff)

    return ApplyResult(
        patched_content=patched_content,
        diff_patch=diff_patch,
        function_name=function_name,
        original_code=orig_code,
        new_code=clean_new_code,
        start_line=start_line,
        end_line=end_line,
        start_byte=start_byte,
        end_byte=start_byte + len(new_bytes),
    )
