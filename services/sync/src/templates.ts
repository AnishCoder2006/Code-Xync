/**
 * Starter code for a new room (competitive-programming style: imports/headers, fast I/O,
 * a solve() and a test-case loop where the language makes that natural), and the room's
 * file name. File names match apps/web/src/lib/languages.ts and the worker registry.
 *
 * Inserted exactly once per room by persistence.ts: the template goes into the INSERT of the
 * room's first ProjectFile, and the database unique key (roomId, path) picks one winner
 * when two sync nodes load a brand-new room at the same time, so the text cannot be
 * duplicated by a CRDT merge of two seeds.
 */
type Template = { file: string; code: string };

const T: Record<string, Template> = {
  cpp: {
    file: "main.cpp",
    code: `#include <bits/stdc++.h>
using namespace std;

using ll = long long;

void solve() {
    // int n; cin >> n;
    cout << "Hello, World!" << '\\n';
}

int main() {
    ios::sync_with_stdio(false);
    cin.tie(nullptr);

    int t = 1;
    // cin >> t;
    while (t--) solve();
    return 0;
}
`,
  },
  c: {
    file: "main.c",
    code: `#include <stdio.h>
#include <stdlib.h>
#include <string.h>

void solve(void) {
    // int n; scanf("%d", &n);
    printf("Hello, World!\\n");
}

int main(void) {
    int t = 1;
    // scanf("%d", &t);
    while (t--) solve();
    return 0;
}
`,
  },
  python: {
    file: "main.py",
    code: `import sys

input = sys.stdin.readline


def solve():
    # n = int(input())
    # a = list(map(int, input().split()))
    print("Hello, World!")


def main():
    t = 1
    # t = int(input())
    for _ in range(t):
        solve()


if __name__ == "__main__":
    main()
`,
  },
  javascript: {
    file: "index.js",
    code: `"use strict";

const data = require("fs").readFileSync(0, "utf8").split(/\\s+/).filter(Boolean);
let pos = 0;
const next = () => data[pos++];

function solve() {
  // const n = Number(next());
  console.log("Hello, World!");
}

let t = 1;
// t = Number(next());
while (t--) solve();
`,
  },
  typescript: {
    file: "main.ts",
    code: `import { readFileSync } from "fs";

const data: string[] = readFileSync(0, "utf8").split(/\\s+/).filter(Boolean);
let pos = 0;
const next = (): string => data[pos++];

function solve(): void {
  // const n = Number(next());
  console.log("Hello, World!");
}

let t = 1;
// t = Number(next());
while (t--) solve();
`,
  },
  java: {
    file: "Main.java",
    code: `import java.io.*;
import java.util.*;

public class Main {
    static BufferedReader br = new BufferedReader(new InputStreamReader(System.in));
    static PrintWriter out = new PrintWriter(new BufferedWriter(new OutputStreamWriter(System.out)));
    static StringTokenizer st;

    static String next() throws IOException {
        while (st == null || !st.hasMoreTokens()) st = new StringTokenizer(br.readLine());
        return st.nextToken();
    }

    static int nextInt() throws IOException { return Integer.parseInt(next()); }

    static void solve() throws IOException {
        // int n = nextInt();
        out.println("Hello, World!");
    }

    public static void main(String[] args) throws IOException {
        int t = 1;
        // t = nextInt();
        while (t-- > 0) solve();
        out.flush();
    }
}
`,
  },
  ruby: {
    file: "main.rb",
    code: `def solve
  # n = gets.to_i
  # a = gets.split.map(&:to_i)
  puts "Hello, World!"
end

t = 1
# t = gets.to_i
t.times { solve }
`,
  },
  php: {
    file: "main.php",
    code: `<?php

function solve(): void {
    // $n = (int) trim(fgets(STDIN));
    echo "Hello, World!", PHP_EOL;
}

$t = 1;
// $t = (int) trim(fgets(STDIN));
while ($t--) solve();
`,
  },
  perl: {
    file: "main.pl",
    code: `use strict;
use warnings;

sub solve {
    # my $n = <STDIN>; chomp $n;
    print "Hello, World!\\n";
}

my $t = 1;
# chomp($t = <STDIN>);
solve() for 1 .. $t;
`,
  },
  lua: {
    file: "main.lua",
    code: `local function solve()
  -- local n = io.read("n")
  print("Hello, World!")
end

local t = 1
-- t = io.read("n")
for _ = 1, t do
  solve()
end
`,
  },
  bash: {
    file: "main.sh",
    code: `#!/usr/bin/env bash
set -euo pipefail

solve() {
  # read -r n
  echo "Hello, World!"
}

t=1
# read -r t
for ((i = 0; i < t; i++)); do
  solve
done
`,
  },
  csharp: {
    file: "Program.cs",
    code: `using System;
using System.Collections.Generic;
using System.Linq;

public class Program
{
    static void Solve()
    {
        // int n = int.Parse(Console.ReadLine());
        Console.WriteLine("Hello, World!");
    }

    public static void Main()
    {
        int t = 1;
        // t = int.Parse(Console.ReadLine());
        while (t-- > 0) Solve();
    }
}
`,
  },
  go: {
    file: "main.go",
    code: `package main

import (
	"bufio"
	"fmt"
	"os"
)

var reader = bufio.NewReader(os.Stdin)
var writer = bufio.NewWriter(os.Stdout)

func solve() {
	// var n int
	// fmt.Fscan(reader, &n)
	fmt.Fprintln(writer, "Hello, World!")
}

func main() {
	defer writer.Flush()
	t := 1
	// fmt.Fscan(reader, &t)
	for ; t > 0; t-- {
		solve()
	}
}
`,
  },
  rust: {
    file: "main.rs",
    code: `use std::io::{self, BufWriter, Read, Write};

fn solve(out: &mut impl Write) {
    // let n: usize = it.next().unwrap().parse().unwrap();
    writeln!(out, "Hello, World!").unwrap();
}

fn main() {
    let mut input = String::new();
    io::stdin().read_to_string(&mut input).unwrap();
    let mut _it = input.split_ascii_whitespace();
    let mut out = BufWriter::new(io::stdout().lock());

    let t = 1;
    // let t: usize = _it.next().unwrap().parse().unwrap();
    for _ in 0..t {
        solve(&mut out);
    }
}
`,
  },
  kotlin: {
    file: "Main.kt",
    code: `import java.io.*
import java.util.*

fun solve() {
    // val n = readLine()!!.trim().toInt()
    println("Hello, World!")
}

fun main() {
    var t = 1
    // t = readLine()!!.trim().toInt()
    repeat(t) { solve() }
}
`,
  },
  swift: {
    file: "main.swift",
    code: `import Foundation

func solve() {
    // let n = Int(readLine()!)!
    print("Hello, World!")
}

var t = 1
// t = Int(readLine()!)!
for _ in 0..<t {
    solve()
}
`,
  },
  scala: {
    file: "Main.scala",
    code: `import scala.io.StdIn

object Main {
  def solve(): Unit = {
    // val n = StdIn.readLine().trim.toInt
    println("Hello, World!")
  }

  def main(args: Array[String]): Unit = {
    var t = 1
    // t = StdIn.readLine().trim.toInt
    for (_ <- 1 to t) solve()
  }
}
`,
  },
  dart: {
    file: "main.dart",
    code: `import 'dart:io';

void solve() {
  // final n = int.parse(stdin.readLineSync()!);
  print('Hello, World!');
}

void main() {
  var t = 1;
  // t = int.parse(stdin.readLineSync()!);
  for (var i = 0; i < t; i++) {
    solve();
  }
}
`,
  },
  r: {
    file: "main.R",
    code: `con <- file("stdin", "r")

solve <- function() {
  # n <- as.integer(readLines(con, n = 1))
  cat("Hello, World!\\n")
}

t <- 1
# t <- as.integer(readLines(con, n = 1))
for (i in seq_len(t)) solve()
close(con)
`,
  },
  julia: {
    file: "main.jl",
    code: `function solve()
    # n = parse(Int, readline())
    println("Hello, World!")
end

function main()
    t = 1
    # t = parse(Int, readline())
    for _ in 1:t
        solve()
    end
end

main()
`,
  },
  elixir: {
    file: "main.exs",
    code: `defmodule Main do
  def solve do
    # n = IO.gets("") |> String.trim() |> String.to_integer()
    IO.puts("Hello, World!")
  end

  def main do
    t = 1
    # t = IO.gets("") |> String.trim() |> String.to_integer()
    Enum.each(1..t, fn _ -> solve() end)
  end
end

Main.main()
`,
  },
  clojure: {
    file: "main.clj",
    code: `(ns main)

(defn solve []
  ;; (let [n (Integer/parseInt (read-line))] ...)
  (println "Hello, World!"))

(defn -main []
  (let [t 1]
    ;; t (Integer/parseInt (read-line))
    (dotimes [_ t] (solve))))

(-main)
`,
  },
  fsharp: {
    file: "Program.fs",
    code: `open System

let solve () =
    // let n = Console.ReadLine() |> int
    printfn "Hello, World!"

[<EntryPoint>]
let main _ =
    let t = 1
    // let t = Console.ReadLine() |> int
    for _ in 1 .. t do solve ()
    0
`,
  },
  "objective-c": {
    file: "main.m",
    code: `#import <Foundation/Foundation.h>

void solve(void) {
    // int n; scanf("%d", &n);
    printf("Hello, World!\\n");
}

int main(int argc, const char * argv[]) {
    @autoreleasepool {
        int t = 1;
        // scanf("%d", &t);
        while (t--) solve();
    }
    return 0;
}
`,
  },
  pascal: {
    file: "main.pas",
    code: `program Main;

procedure Solve;
begin
  { var n: integer; readln(n); }
  writeln('Hello, World!');
end;

var
  t, i: integer;
begin
  t := 1;
  { readln(t); }
  for i := 1 to t do
    Solve;
end.
`,
  },
  scheme: {
    file: "main.scm",
    code: `(define (solve)
  ;; (define n (read))
  (display "Hello, World!")
  (newline))

(define (main)
  (let loop ((t 1))
    (when (> t 0)
      (solve)
      (loop (- t 1)))))

(main)
`,
  },
  vb: {
    file: "Program.vb",
    code: `Imports System

Module Program
    Sub Solve()
        ' Dim n As Integer = Integer.Parse(Console.ReadLine())
        Console.WriteLine("Hello, World!")
    End Sub

    Sub Main()
        Dim t As Integer = 1
        ' t = Integer.Parse(Console.ReadLine())
        For i As Integer = 1 To t
            Solve()
        Next
    End Sub
End Module
`,
  },
  powershell: {
    file: "main.ps1",
    code: `function Solve {
    # $n = [int](Read-Host)
    Write-Output "Hello, World!"
}

$t = 1
# $t = [int](Read-Host)
for ($i = 0; $i -lt $t; $i++) {
    Solve
}
`,
  },
  coffeescript: {
    file: "main.coffee",
    code: `data = require('fs').readFileSync(0, 'utf8').split(/\\s+/).filter(Boolean)
pos = 0
nextToken = -> data[pos++]

solve = ->
  # n = Number nextToken()
  console.log 'Hello, World!'

t = 1
# t = Number nextToken()
solve() for [1..t]
`,
  },
  solidity: {
    file: "Contract.sol",
    code: `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

contract Main {
    string public greeting = "Hello, World!";

    function setGreeting(string calldata newGreeting) external {
        greeting = newGreeting;
    }
}
`,
  },
  sql: {
    file: "query.sql",
    code: `-- Write your query here.
SELECT 'Hello, World!' AS greeting;
`,
  },
};

/** Starter template for a room language, or a plain file for unknown ids. */
export function templateFor(language: string): Template {
  return T[language] ?? { file: "main.txt", code: "" };
}

export const TEMPLATE_LANGUAGES = Object.keys(T);
