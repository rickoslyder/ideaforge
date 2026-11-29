import Lean
import IdeaforgeTables

open Lean

-- Metaprogram auditing EVERY .thmInfo, .defnInfo, .opaqueInfo, .axiomInfo,
-- .inductInfo, .ctorInfo, .recInfo, and .quotInfo declaration belonging to any
-- `IdeaforgeTables*` module via `env.getModuleIdxFor?` (immune to namespace-escape tricks)
-- to ensure ZERO non-standard axioms (no `sorryAx`, `Lean.ofReduceBool`,
-- `Lean.trustCompiler`, custom axioms, or opaque decls).

private def allowedAxioms : List Name :=
  [``propext, ``Quot.sound, ``Classical.choice]

private def isTargetModule (modName : Name) : Bool :=
  match modName.components with
  | `IdeaforgeTables :: _ => true
  | _ => false

-- Filter ONLY Lean compiler-generated IR artifacts (`_cstage1`, `_cstage2`, `_spec_*`, etc.)
-- while STILL auditing `private theorem`, `private def`, `private opaque`, and `private axiom`
-- via `privateToUserName?` unwrapping!
private def isCompilerAuxDecl (n : Name) : Bool :=
  let unwrapped := (privateToUserName? n).getD n
  unwrapped.isInternalDetail

#eval show CoreM Unit from do
  let env ← getEnv
  let moduleNames := env.header.moduleNames

  let mut targetModIdxs : List Nat := []
  let mut targetModNames : List Name := []
  let mut generatedModIdx : Option Nat := none
  let mut theoremsModIdx : Option Nat := none

  for i in [0:moduleNames.size] do
    let mName := moduleNames[i]!
    if isTargetModule mName then
      targetModIdxs := i :: targetModIdxs
      targetModNames := mName :: targetModNames
      if mName == `IdeaforgeTables.Generated then
        generatedModIdx := some i
      if mName == `IdeaforgeTables.Theorems then
        theoremsModIdx := some i

  if generatedModIdx.isNone || theoremsModIdx.isNone then
    throwError s!"AxiomAudit failed: expected IdeaforgeTables.Generated and IdeaforgeTables.Theorems in imported modules, found {targetModNames}"

  let mut auditedDecls : Nat := 0
  let mut auditedTheorems : Nat := 0
  let mut namedBehavioralTheorems : Nat := 0
  let mut auditedDefs : Nat := 0
  let mut auditedInductives : Nat := 0
  let mut customAxioms : List Name := []
  let mut opaqueDecls : List Name := []
  let mut violations : List String := []

  for (name, cinfo) in env.constants.toList do
    let some modIdx := env.getModuleIdxFor? name
      | continue
    if !targetModIdxs.contains modIdx then
      continue
    if isCompilerAuxDecl name then
      continue

    match cinfo with
    | .axiomInfo _ =>
      auditedDecls := auditedDecls + 1
      customAxioms := name :: customAxioms
      violations := s!"Custom axiom forbidden: {name}" :: violations
    | .opaqueInfo _ =>
      auditedDecls := auditedDecls + 1
      opaqueDecls := name :: opaqueDecls
      violations := s!"Opaque declaration forbidden: {name}" :: violations
    | .thmInfo _ =>
      auditedDecls := auditedDecls + 1
      auditedTheorems := auditedTheorems + 1
      if theoremsModIdx == some modIdx then
        namedBehavioralTheorems := namedBehavioralTheorems + 1
      let axioms ← Lean.collectAxioms name
      for ax in axioms do
        if !allowedAxioms.contains ax then
          violations := s!"Theorem {name} depends on forbidden axiom {ax}" :: violations
    | .defnInfo _ =>
      auditedDecls := auditedDecls + 1
      auditedDefs := auditedDefs + 1
      let axioms ← Lean.collectAxioms name
      for ax in axioms do
        if !allowedAxioms.contains ax then
          violations := s!"Definition {name} depends on forbidden axiom {ax}" :: violations
    | .inductInfo _ | .ctorInfo _ | .recInfo _ | .quotInfo _ =>
      auditedDecls := auditedDecls + 1
      auditedInductives := auditedInductives + 1
      let axioms ← Lean.collectAxioms name
      for ax in axioms do
        if !allowedAxioms.contains ax then
          violations := s!"Inductive/type declaration {name} depends on forbidden axiom {ax}" :: violations

  if namedBehavioralTheorems < 25 then
    throwError s!"AxiomAudit failed: expected at least 25 named theorems in IdeaforgeTables.Theorems, found {namedBehavioralTheorems}"

  if !violations.isEmpty then
    throwError s!"AxiomAudit FAILED with {violations.length} violation(s):\n{String.intercalate "\n" violations}"

  IO.println s!"AxiomAudit PASSED: audited {auditedDecls} module declarations across {targetModIdxs.length} modules ({auditedTheorems} theorems, {namedBehavioralTheorems} named Theorems.lean theorems, {auditedDefs} defs, {auditedInductives} induct/ctor/rec decls), 0 custom axioms, 0 opaque decls, 0 forbidden axioms."
