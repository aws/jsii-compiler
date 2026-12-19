/*
 * The jsii validator: the checks that run on the finished assembly, in the
 * same order and with the same messages as main's `src/validator.ts`.
 *
 * It works on the assembly alone. The assembler
 * hands it the declaration it read each type and member from (`bindings`), so
 * that a diagnostic points at the same place in the source; it asks the
 * TypeScript 7 process nothing.
 */
/* eslint-disable @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return */
import assert from 'node:assert';
import * as spec from '@jsii/spec';
import deepEqual from 'fast-deep-equal';

import * as Case from './case';
import { DiagnosticCategory } from './diagnostic';
import { Code, DiagnosticLocation, DiagnosticMessageFormatter, JsiiDiagnostic } from './jsii-diagnostic';
import { ProjectInfo } from './project-info';
import { isAllowedCovariantSubtype } from './type-analysis';
import { createTypeResolver } from './type-reference';

export interface ValidationResult {
  readonly diagnostics: readonly JsiiDiagnostic[];
  readonly emitSkipped: boolean;
  readonly usedFeatures?: spec.JsiiFeature[];
}

/**
 * What the validator needs from the assembler to bind its diagnostics to the
 * source. Without it (as in tests that hand-write an assembly), diagnostics
 * have no location, as on main for a member with no declaration.
 */
export interface ValidatorBindings {
  /** TypeScript 7's `SyntaxKind`. */
  readonly syntaxKind: any;
  /** The TypeScript 7 declaration the assembler read a type or member from. */
  nodeOf(element: object): any | undefined;
  /** Creates the diagnostic bound to `node`, with the assembler's inline suppressions applied. */
  create<T extends DiagnosticMessageFormatter>(
    code: Code<T>,
    node: any | undefined,
    ...args: Parameters<T>
  ): JsiiDiagnostic;
  /** The location of `node`, for related information. */
  location(node: any | undefined): Promise<DiagnosticLocation | undefined>;
}

const UNBOUND: ValidatorBindings = {
  nodeOf: () => undefined,
  syntaxKind: {},
  create: (code, _node, ...args) => code.create(undefined, ...args),
  location: async () => undefined,
};

export class Validator {
  public static VALIDATIONS: ValidationFunction[] = _defaultValidations();

  public constructor(
    public readonly projectInfo: ProjectInfo,
    public readonly assembly: spec.Assembly,
    public readonly bindings: ValidatorBindings = UNBOUND,
  ) {}

  public async emit(): Promise<ValidationResult> {
    const diagnostics = new Array<JsiiDiagnostic>();
    const usedFeatures = new Array<spec.JsiiFeature>();

    for (const validation of Validator.VALIDATIONS) {
      await validation(this, this.assembly, diagnostics.push.bind(diagnostics), usedFeatures.push.bind(usedFeatures));
    }

    return {
      diagnostics,
      emitSkipped: diagnostics.some((diag) => diag.category === DiagnosticCategory.Error),
      usedFeatures,
    };
  }
}

export type DiagnosticEmitter = (diag: JsiiDiagnostic) => void;
export type FeatureTracker = (feat: spec.JsiiFeature) => void;
export type ValidationFunction = (
  validator: Validator,
  assembly: spec.Assembly,
  diagnostic: DiagnosticEmitter,
  useFeatures: FeatureTracker,
) => void | Promise<void>;

function _defaultValidations(): ValidationFunction[] {
  // The same order as on main, which decides the order of the diagnostics.
  return [
    _enumMembersMustUserUpperSnakeCase,
    _memberNamesMustUseCamelCase,
    _staticConstantNamesMustUseUpperSnakeCase,
    _memberNamesMustNotLookLikeJavaGettersOrSetters,
    _allTypeReferencesAreValid,
    _inheritanceDoesNotChangeContracts,
    _staticMembersAndNestedTypesMustNotSharePascalCaseName,
    _typeNamesMustNotConflictWithGoConstructors,
    _abstractClassesMustImplementAllProperties,
  ];

  function _enumMembersMustUserUpperSnakeCase(
    validator: Validator,
    assembly: spec.Assembly,
    diagnostic: DiagnosticEmitter,
  ) {
    const { bindings } = validator;
    for (const type of _allTypes(assembly)) {
      if (!spec.isEnumType(type)) {
        continue;
      }

      const enumNode = bindings.nodeOf(type);
      for (const member of type.members) {
        if (member.name && !isConstantCase(member.name)) {
          // https://github.com/aws/jsii-compiler/issues/3338
          const memberNode = bindings.nodeOf(member);
          report(
            validator,
            diagnostic,
            JsiiDiagnostic.JSII_8001_ALL_CAPS_ENUM_MEMBERS,
            memberNode?.name ?? declarationName(enumNode),
            member.name,
            type.fqn,
          );
        }
      }
    }
  }

  function _memberNamesMustUseCamelCase(validator: Validator, assembly: spec.Assembly, diagnostic: DiagnosticEmitter) {
    for (const { member, type } of _allMembers(assembly)) {
      if (member.static && (member as spec.Property).const) {
        continue;
      }
      if (member.name && member.name !== Case.camel(member.name)) {
        report(
          validator,
          diagnostic,
          JsiiDiagnostic.JSII_8002_CAMEL_CASED_MEMBERS,
          declarationName(validator.bindings.nodeOf(member)),
          member.name,
          type.fqn,
        );
      }
    }
  }

  function _staticConstantNamesMustUseUpperSnakeCase(
    validator: Validator,
    assembly: spec.Assembly,
    diagnostic: DiagnosticEmitter,
  ) {
    for (const { member, type } of _allMembers(assembly)) {
      if (!member.static || !(member as spec.Property).const) {
        continue;
      }
      if (
        member.name &&
        !isConstantCase(member.name) &&
        member.name !== Case.pascal(member.name) &&
        member.name !== Case.camel(member.name)
      ) {
        report(
          validator,
          diagnostic,
          JsiiDiagnostic.JSII_8003_STATIC_CONST_CASING,
          declarationName(validator.bindings.nodeOf(member)),
          member.name,
          type.name,
        );
      }
    }
  }

  function _memberNamesMustNotLookLikeJavaGettersOrSetters(
    validator: Validator,
    assembly: spec.Assembly,
    diagnostic: DiagnosticEmitter,
  ) {
    for (const { member, type } of _allMembers(assembly)) {
      if (!member.name) {
        continue;
      }
      const snakeName = Case.snake(member.name);
      if (snakeName.startsWith('get_') && _isEmpty((member as spec.Method).parameters)) {
        report(
          validator,
          diagnostic,
          JsiiDiagnostic.JSII_5000_JAVA_GETTERS,
          declarationName(validator.bindings.nodeOf(member)),
          member.name,
          type.name,
        );
      } else if (snakeName.startsWith('set_') && ((member as spec.Method).parameters ?? []).length === 1) {
        report(
          validator,
          diagnostic,
          JsiiDiagnostic.JSII_5001_JAVA_SETTERS,
          declarationName(validator.bindings.nodeOf(member)),
          member.name,
          type.name,
        );
      }
    }
  }

  /**
   * Every named type the assembly refers to exists, in this assembly (JSII3000) or in a dependency (JSII9000,
   * JSII9001). Moved here from the assembler (#3079).
   */
  function _allTypeReferencesAreValid(validator: Validator, assembly: spec.Assembly, diagnostic: DiagnosticEmitter) {
    const { bindings } = validator;
    const refs: TypeReferenceSite[] = [];
    const types = Object.values(assembly.types ?? {}).filter(spec.isClassOrInterfaceType);
    for (const type of types) {
      refs.push(...declarationReferences(type, bindings));
    }
    for (const type of types) {
      for (const prop of type.properties ?? []) {
        collectNamedTypes(refs, prop.type, bindings.nodeOf(prop)?.type);
      }
    }
    for (const type of types) {
      for (const method of type.methods ?? []) {
        collectNamedTypes(refs, method.returns?.type, bindings.nodeOf(method)?.type);
        for (const param of method.parameters ?? []) {
          collectNamedTypes(refs, param.type, bindings.nodeOf(param)?.type);
        }
      }
    }
    for (const ref of refs) {
      _reportUnknownTypeReference(validator, assembly, diagnostic, ref);
    }
  }

  /** Report a reference to a type that is not in this assembly (JSII3000) or not in a dependency (JSII9000, JSII9001). */
  function _reportUnknownTypeReference(
    validator: Validator,
    assembly: spec.Assembly,
    diagnostic: DiagnosticEmitter,
    { fqn, node }: TypeReferenceSite,
  ) {
    const [assm] = fqn.split('.');
    if (assm === assembly.name) {
      if (!(fqn in (assembly.types ?? {}))) {
        report(validator, diagnostic, JsiiDiagnostic.JSII_3000_EXPORTED_API_USES_HIDDEN_TYPE, node, fqn);
      }
      return;
    }
    const dependency = validator.projectInfo.dependencyClosure.find((dep) => dep.name === assm);
    if (dependency == null) {
      report(validator, diagnostic, JsiiDiagnostic.JSII_9000_UNKNOWN_MODULE, node, assm);
    } else if (!(fqn in (dependency.types ?? {}))) {
      report(validator, diagnostic, JsiiDiagnostic.JSII_9001_TYPE_NOT_FOUND, node, { fqn });
    }
  }

  async function _inheritanceDoesNotChangeContracts(
    validator: Validator,
    assembly: spec.Assembly,
    diagnostic: DiagnosticEmitter,
    useFeature: FeatureTracker,
  ) {
    const _dereference = createTypeResolver(assembly, validator.projectInfo.dependencyClosure);
    const { bindings } = validator;
    const SyntaxKind = bindings.syntaxKind;
    // The declarations of the members that `_allImplementations` borrows from base classes.
    const borrowedNodes = new WeakMap<object, any>();
    const nodeOf = (element: object) => borrowedNodes.get(element) ?? bindings.nodeOf(element);
    // A parameter's declaration is the method's parameter at that index.
    const paramNodeOf = (method: spec.Method, index: number) =>
      bindings.nodeOf(method.parameters![index]) ?? nodeOf(method)?.parameters?.[index];
    const visibilityModifier = (node: any) =>
      (node?.modifiers ?? []).find(
        (mod: any) => mod.kind === SyntaxKind.PublicKeyword || mod.kind === SyntaxKind.ProtectedKeyword,
      );
    // The `?` of a property signature is its `postfixToken` in the TypeScript 7 AST.
    const questionToken = (node: any) =>
      node?.questionToken ?? (node?.postfixToken?.kind === SyntaxKind.QuestionToken ? node.postfixToken : undefined);
    const related = async (diag: JsiiDiagnostic, node: any) =>
      diag.maybeAddRelatedInformation(await bindings.location(node), 'The implemented declaration is here.');

    for (const type of _allTypes(assembly)) {
      if (spec.isClassType(type)) {
        for (const method of type.methods ?? []) {
          await _validateMethodOverride(method, type);
        }
        for (const property of type.properties ?? []) {
          await _validatePropertyOverride(property, type);
        }
      }
      if (spec.isClassOrInterfaceType(type) && (type.interfaces?.length ?? 0) > 0) {
        for (const method of _allImplementations(type, (t) => t.methods)) {
          await _validateMethodImplementation(method, type);
        }
        for (const property of _allImplementations(type, (t) => t.properties)) {
          await _validatePropertyImplementation(property, type);
        }
      }
    }

    /**
     * Lists all "implementations" from the given type, using the provided
     * implementation getter. Note that abstract members may be part of the
     * result (in particular, if `type` is an interface type, or if it's an
     * abstract class with unimplemented members) -- I just couldn't come up
     * with a name that actually describes this.
     *
     * @param type   the type which implemented members are needed.
     * @param getter the getter to obtain methods or properties from the type.
     *
     * @returns a list of members (possibly empty, always defined)
     */
    function _allImplementations<T extends spec.Property | spec.Method>(
      type: spec.ClassType | spec.InterfaceType,
      getter: (type: spec.ClassType | spec.InterfaceType) => T[] | undefined,
    ): T[] {
      const result = new Array<T>();
      const known = new Set<string>();

      for (const member of getter(type) ?? []) {
        result.push(member);
        known.add(member.name);
      }

      if (spec.isClassType(type) && type.base) {
        // We have a parent class, collect their concrete members, too (recursively)...
        const base = _dereference(type.base);
        assert(base != null && spec.isClassType(base));
        for (const member of _allImplementations(base, getter)) {
          if (known.has(member.name)) {
            continue;
          }
          // The member is copied, so that its `overrides` property won't be
          // altered, since this member is "borrowed" from a parent type. We
          // only check it, but should not record `overrides` relationships to
          // it as those could be invalid per the parent type (i.e: the parent
          // member may not be able to implement an interface, if that type does
          // not actually declare implementing that).
          const memberCopy = { ...member };
          // Forward the related node if there's one, so diagnostics are bound.
          const node = nodeOf(member);
          if (node != null) {
            borrowedNodes.set(memberCopy, node);
          }

          result.push(memberCopy);
          known.add(member.name);
        }
      }

      return result;
    }

    async function _validateMethodOverride(method: spec.Method, type: spec.ClassType): Promise<boolean> {
      if (!type.base) {
        return false;
      }
      const baseType = _dereference(type.base) as spec.ClassType;
      if (!baseType) {
        return false;
      }
      const overridden = (baseType.methods ?? []).find((m) => m.name === method.name);
      if (!overridden) {
        return _validateMethodOverride(method, baseType);
      }
      await _assertSignaturesMatch(overridden, method, `${type.fqn}#${method.name}`, `overriding ${baseType.fqn}`, {
        allowReturnTypeCovariance: true,
      });
      method.overrides = baseType.fqn;
      return true;
    }

    async function _validatePropertyOverride(property: spec.Property, type: spec.ClassType): Promise<boolean> {
      if (!type.base) {
        return false;
      }
      const baseType = _dereference(type.base) as spec.ClassType;
      if (!baseType) {
        return false;
      }
      const overridden = (baseType.properties ?? []).find((p) => p.name === property.name);
      if (!overridden) {
        return _validatePropertyOverride(property, baseType);
      }
      await _assertPropertiesMatch(overridden, property, `${type.fqn}#${property.name}`, `overriding ${baseType.fqn}`, {
        allowCovariance: true,
      });
      property.overrides = baseType.fqn;
      return true;
    }

    async function _validateMethodImplementation(
      method: spec.Method,
      type: spec.ClassType | spec.InterfaceType,
    ): Promise<boolean> {
      if (!type.interfaces) {
        // Abstract classes may not directly implement all members, need to check their supertypes...
        if (spec.isClassType(type) && type.base && type.abstract) {
          return _validateMethodImplementation(method, _dereference(type.base) as spec.ClassType);
        }
        return false;
      }
      for (const iface of type.interfaces) {
        const ifaceType = _dereference(iface) as spec.InterfaceType;
        const implemented = (ifaceType.methods ?? []).find((m) => m.name === method.name);
        if (implemented) {
          await _assertSignaturesMatch(
            implemented,
            method,
            `${type.fqn}#${method.name}`,
            `implementing ${ifaceType.fqn}`,
            {
              allowReturnTypeCovariance: false,
            },
          );
          // We won't replace a previous overrides declaration from a method override, as those have
          // higher precedence than an initial implementation.
          method.overrides = method.overrides ?? iface;
          return true;
        }
        if (await _validateMethodImplementation(method, ifaceType)) {
          return true;
        }
      }
      return false;
    }

    async function _validatePropertyImplementation(
      property: spec.Property,
      type: spec.ClassType | spec.InterfaceType,
    ): Promise<boolean> {
      if (!type.interfaces) {
        // Abstract classes may not directly implement all members, need to check their supertypes...
        if (spec.isClassType(type) && type.base && type.abstract) {
          return _validatePropertyImplementation(property, _dereference(type.base) as spec.ClassType);
        }
        return false;
      }
      for (const iface of type.interfaces) {
        const ifaceType = _dereference(iface) as spec.InterfaceType;
        const implemented = (ifaceType.properties ?? []).find((p) => p.name === property.name);
        if (implemented) {
          await _assertPropertiesMatch(
            implemented,
            property,
            `${type.fqn}#${property.name}`,
            `implementing ${ifaceType.fqn}`,
            { allowCovariance: false },
          );
          // We won't replace a previous overrides declaration from a property override, as those
          // have higher precedence than an initial implementation.
          property.overrides = property.overrides ?? ifaceType.fqn;
          return true;
        }
        if (await _validatePropertyImplementation(property, ifaceType)) {
          return true;
        }
      }
      return false;
    }

    async function _assertSignaturesMatch(
      expected: spec.Method,
      actual: spec.Method,
      label: string,
      action: string,
      opts: {
        allowReturnTypeCovariance: boolean;
      },
    ) {
      const actualNode = nodeOf(actual);
      const expectedNode = nodeOf(expected);

      if (!!expected.protected !== !!actual.protected) {
        const expVisibility = expected.protected ? 'protected' : 'public';
        const actVisibility = actual.protected ? 'protected' : 'public';
        await related(
          report(
            validator,
            diagnostic,
            JsiiDiagnostic.JSII_5002_OVERRIDE_CHANGES_VISIBILITY,
            visibilityModifier(actualNode) ?? declarationName(actualNode),
            label,
            action,
            actVisibility,
            expVisibility,
          ),
          visibilityModifier(expectedNode) ?? declarationName(expectedNode),
        );
      }

      // Types must generally be the same, but can be covariant sometimes
      if (!deepEqual(actual.returns, expected.returns)) {
        const actualReturnType = actual.returns?.type;
        const expectedReturnType = expected.returns?.type;

        if (
          // return type covariance is allowed
          opts.allowReturnTypeCovariance &&
          // static members can never change
          !actual.static &&
          // this is a valid covariant return type (actual is more specific than expected)
          isAllowedCovariantSubtype(actualReturnType, expectedReturnType, _dereference)
        ) {
          useFeature('class-covariant-overrides');
        } else {
          const expType = spec.describeTypeReference(expectedReturnType);
          const actType = spec.describeTypeReference(actualReturnType);
          await related(
            report(
              validator,
              diagnostic,
              JsiiDiagnostic.JSII_5003_OVERRIDE_CHANGES_RETURN_TYPE,
              actualNode?.type ?? declarationName(actualNode),
              label,
              action,
              actType,
              expType,
            ),
            expectedNode?.type ?? declarationName(expectedNode),
          );
        }
      }
      const expectedParams = expected.parameters ?? [];
      const actualParams = actual.parameters ?? [];
      if (expectedParams.length !== actualParams.length) {
        await related(
          report(
            validator,
            diagnostic,
            JsiiDiagnostic.JSII_5005_OVERRIDE_CHANGES_PARAM_COUNT,
            declarationName(actualNode),
            label,
            action,
            actualParams.length,
            expectedParams.length,
          ),
          declarationName(expectedNode),
        );
        return;
      }
      for (let i = 0; i < expectedParams.length; i++) {
        const expParam = expectedParams[i];
        const actParam = actualParams[i];
        const actParamNode = paramNodeOf(actual, i);
        const expParamNode = paramNodeOf(expected, i);
        if (!deepEqual(expParam.type, actParam.type)) {
          await related(
            report(
              validator,
              diagnostic,
              JsiiDiagnostic.JSII_5006_OVERRIDE_CHANGES_PARAM_TYPE,
              actParamNode?.type ?? declarationName(actParamNode),
              label,
              action,
              actParam,
              expParam,
            ),
            expParamNode?.type ?? declarationName(expParamNode),
          );
        }
        // Not-ing those to force the values to a strictly boolean context (they're optional, undefined means false)
        if (expParam.variadic !== actParam.variadic) {
          await related(
            report(
              validator,
              diagnostic,
              JsiiDiagnostic.JSII_5007_OVERRIDE_CHANGES_VARIADIC,
              actParamNode?.dotDotDotToken ?? declarationName(actParamNode),
              label,
              action,
              actParam.variadic,
              expParam.variadic,
            ),
            expParamNode?.dotDotDotToken ?? declarationName(expParamNode),
          );
        }
        if (expParam.optional !== actParam.optional) {
          await related(
            report(
              validator,
              diagnostic,
              JsiiDiagnostic.JSII_5008_OVERRIDE_CHANGES_PARAM_OPTIONAL,
              questionToken(actParamNode) ?? actParamNode?.type ?? declarationName(actParamNode),
              label,
              action,
              actParam,
              expParam,
            ),
            questionToken(expParamNode) ?? expParamNode?.type ?? declarationName(expParamNode),
          );
        }
      }
    }

    async function _assertPropertiesMatch(
      expected: spec.Property,
      actual: spec.Property,
      label: string,
      action: string,
      opts: {
        allowCovariance: boolean;
      },
    ) {
      const actualNode = nodeOf(actual);
      const expectedNode = nodeOf(expected);
      if (!!expected.protected !== !!actual.protected) {
        const expVisibility = expected.protected ? 'protected' : 'public';
        const actVisibility = actual.protected ? 'protected' : 'public';
        await related(
          report(
            validator,
            diagnostic,
            JsiiDiagnostic.JSII_5002_OVERRIDE_CHANGES_VISIBILITY,
            visibilityModifier(actualNode) ?? declarationName(actualNode),
            label,
            action,
            actVisibility,
            expVisibility,
          ),
          visibilityModifier(expectedNode) ?? declarationName(expectedNode),
        );
      }

      // Types must generally be the same, but can be covariant sometimes
      if (!deepEqual(actual.type, expected.type)) {
        if (
          // return type covariance is allowed
          opts.allowCovariance &&
          // static members can never change
          !actual.static &&
          // immutable properties may change in some case, as long as they are covariant
          actual.immutable &&
          isAllowedCovariantSubtype(actual.type, expected.type, _dereference)
        ) {
          useFeature('class-covariant-overrides');
        } else {
          await related(
            report(
              validator,
              diagnostic,
              JsiiDiagnostic.JSII_5004_OVERRIDE_CHANGES_PROP_TYPE,
              actualNode?.type ?? declarationName(actualNode),
              label,
              action,
              actual.type,
              expected.type,
            ),
            expectedNode?.type ?? declarationName(expectedNode),
          );
        }
      }
      if (expected.immutable !== actual.immutable) {
        const readonlyModifier = (node: any) =>
          (node?.modifiers ?? []).find((mod: any) => mod.kind === SyntaxKind.ReadonlyKeyword);
        await related(
          report(
            validator,
            diagnostic,
            JsiiDiagnostic.JSII_5010_OVERRIDE_CHANGES_MUTABILITY,
            readonlyModifier(actualNode) ?? declarationName(actualNode),
            label,
            action,
            actual.immutable,
            expected.immutable,
          ),
          readonlyModifier(expectedNode) ?? declarationName(expectedNode),
        );
      }
      if (expected.optional !== actual.optional) {
        await related(
          report(
            validator,
            diagnostic,
            JsiiDiagnostic.JSII_5009_OVERRIDE_CHANGES_PROP_OPTIONAL,
            questionToken(actualNode) ?? actualNode?.type ?? declarationName(actualNode),
            label,
            action,
            actual.optional,
            expected.optional,
          ),
          questionToken(expectedNode) ?? expectedNode?.type ?? declarationName(expectedNode),
        );
      }
    }
  }

  /**
   * A static member and a nested type of a type may not have the same PascalCased name (JSII5020), as Go uses that
   * name for both. Moved here from the assembler (#3089).
   */
  async function _staticMembersAndNestedTypesMustNotSharePascalCaseName(
    validator: Validator,
    assembly: spec.Assembly,
    diagnostic: DiagnosticEmitter,
  ) {
    const { bindings } = validator;
    for (const nestedType of Object.values(assembly.types ?? {})) {
      if (nestedType.namespace == null) {
        continue;
      }
      const nestingType = assembly.types![`${assembly.name}.${nestedType.namespace}`];
      if (nestingType == null) {
        continue;
      }
      const nestedTypeName = Case.pascal(nestedType.name);
      const members: Array<spec.Property | spec.Method | spec.EnumMember> = spec.isClassOrInterfaceType(nestingType)
        ? [
            ...(nestingType.methods ?? []).filter((m) => m.static),
            ...(nestingType.properties ?? []).filter((p) => p.static),
          ]
        : nestingType.members;
      for (const member of members) {
        const name = spec.isClassOrInterfaceType(nestingType) ? Case.pascal(member.name) : member.name;
        if (name !== nestedTypeName) {
          continue;
        }
        const node = spec.isClassOrInterfaceType(nestingType)
          ? bindings.nodeOf(member)
          : (bindings.nodeOf(nestingType)?.members ?? []).find((m: any) => m.name?.text === member.name);
        report(
          validator,
          diagnostic,
          JsiiDiagnostic.JSII_5020_STATIC_MEMBER_CONFLICTS_WITH_NESTED_TYPE,
          node,
          nestingType,
          member,
          nestedType,
        ).addRelatedInformationIf(
          await bindings.location(bindings.nodeOf(nestedType)),
          'This is the conflicting nested type declaration',
        );
      }
    }
  }

  /**
   * An abstract class declares every optional property of the interfaces it implements, at least as `abstract`
   * (JSII5021); TypeScript already requires the others. Moved here from the assembler (#3089).
   */
  async function _abstractClassesMustImplementAllProperties(
    validator: Validator,
    assembly: spec.Assembly,
    diagnostic: DiagnosticEmitter,
  ) {
    const { bindings } = validator;
    const _dereference = createTypeResolver(assembly, validator.projectInfo.dependencyClosure);
    for (const type of Object.values(assembly.types ?? {})) {
      if (!spec.isClassType(type) || !type.abstract) {
        continue;
      }
      const classProps = new Set<string>();
      for (let t: spec.Type | undefined = type; t != null && spec.isClassType(t); ) {
        for (const prop of t.properties ?? []) {
          classProps.add(prop.name);
        }
        t = t.base != null ? _dereference(t.base) : undefined;
      }
      const check = async (interfaceFqn: string) => {
        const intf = _dereference(interfaceFqn);
        if (intf == null || !spec.isInterfaceType(intf)) {
          return;
        }
        for (const prop of intf.properties ?? []) {
          if (prop.optional && !classProps.has(prop.name)) {
            report(
              validator,
              diagnostic,
              JsiiDiagnostic.JSII_5021_ABSTRACT_CLASS_MISSING_PROP_IMPL,
              bindings.nodeOf(type),
              intf,
              type,
              prop.name,
            ).addRelatedInformationIf(
              await bindings.location(bindings.nodeOf(prop)),
              'The implemented declaration is here.',
            );
          }
        }
        for (const extFqn of intf.interfaces ?? []) {
          await check(extFqn);
        }
      };
      for (const implFqn of type.interfaces ?? []) {
        await check(implFqn);
      }
    }
  }

  /** Report a jsii diagnostic at `node` (no location when `node` is undefined). */
  function report<T extends DiagnosticMessageFormatter>(
    validator: Validator,
    diagnostic: DiagnosticEmitter,
    code: Code<T>,
    node: any | undefined,
    ...args: Parameters<T>
  ): JsiiDiagnostic {
    const diag = validator.bindings.create(code, node, ...args);
    diagnostic(diag);
    return diag;
  }

  /**
   * Go generates a `New<Class>` function to construct a class that has a public constructor and is not abstract, and a
   * `New<Class>_Override` function for a subclassable class. Those functions live in the same Go package (the
   * submodule) as the types, so a type with the same name results in invalid code
   * (https://github.com/aws/jsii/issues/3259).
   *
   * Go names a nested type after its nesting types, joined with `_` (`Outer_Inner`).
   */
  async function _typeNamesMustNotConflictWithGoConstructors(
    validator: Validator,
    assembly: spec.Assembly,
    diagnostic: DiagnosticEmitter,
  ) {
    const typesByGoName = new Map<string, spec.Type>();
    for (const type of _allTypes(assembly)) {
      typesByGoName.set(goQualifiedName(type), type);
    }

    for (const cls of _allTypes(assembly)) {
      if (!spec.isClassType(cls) || cls.initializer == null) {
        continue;
      }
      const { pkg, name } = goName(cls);
      const constructors = [
        ...(cls.abstract ? [] : [`New${name}`]),
        ...(cls.docs?.subclassable ?? true ? [`New${name}_Override`] : []),
      ];
      for (const constructorName of constructors) {
        const type = typesByGoName.get(`${pkg}:${constructorName}`);
        if (type == null) {
          continue;
        }
        report(
          validator,
          diagnostic,
          JsiiDiagnostic.JSII_5022_TYPE_NAME_CONFLICTS_WITH_GO_CONSTRUCTOR,
          validator.bindings.nodeOf(type),
          type,
          constructorName,
          cls,
        ).addRelatedInformationIf(
          await validator.bindings.location(validator.bindings.nodeOf(cls)),
          'This is the class that the Go function constructs',
        );
      }
    }

    /** The Go package of a type (its submodule) and its name in that package. */
    function goName(type: spec.Type): { pkg: string; name: string } {
      let name = type.name;
      let namespace = type.namespace;
      for (
        let parent = namespace != null ? assembly.types?.[`${assembly.name}.${namespace}`] : undefined;
        parent != null;
        parent = namespace != null ? assembly.types?.[`${assembly.name}.${namespace}`] : undefined
      ) {
        name = `${parent.name}_${name}`;
        namespace = parent.namespace;
      }
      return { pkg: namespace ?? '', name };
    }

    function goQualifiedName(type: spec.Type): string {
      const { pkg, name } = goName(type);
      return `${pkg}:${name}`;
    }
  }
}

function _allTypes(assm: spec.Assembly): spec.Type[] {
  return Object.values(assm.types ?? {});
}

function _allMethods(assm: spec.Assembly): Array<{ member: spec.Method; type: spec.Type }> {
  const methods = new Array<{ member: spec.Method; type: spec.Type }>();
  for (const type of _allTypes(assm)) {
    if (!spec.isClassOrInterfaceType(type)) {
      continue;
    }
    if (!type.methods) {
      continue;
    }
    for (const method of type.methods) methods.push({ member: method, type });
  }
  return methods;
}

function _allProperties(assm: spec.Assembly): Array<{ member: spec.Property; type: spec.Type }> {
  const properties = new Array<{ member: spec.Property; type: spec.Type }>();
  for (const type of _allTypes(assm)) {
    if (!spec.isClassOrInterfaceType(type)) {
      continue;
    }
    if (!type.properties) {
      continue;
    }
    for (const property of type.properties) properties.push({ member: property, type });
  }
  return properties;
}

function _allMembers(assm: spec.Assembly): Array<{ member: spec.Property | spec.Method; type: spec.Type }> {
  return [..._allMethods(assm), ..._allProperties(assm)];
}

function _isEmpty(array: undefined | any[]): array is undefined {
  return array == null || array.length === 0;
}

/**
 * Return whether an identifier only consists of upperchase characters, digits and underscores
 *
 * We have our own check here (isConstantCase) which is more lenient than what
 * `case.constant()` prescribes. We also want to allow combinations of letters
 * and digits without underscores: `C5A`, which `case` would force to `C5_A`.
 * The hint we print will still use `case.constant()` but that is fine.
 */
function isConstantCase(x: string) {
  return !/[^A-Z0-9_]/.exec(x);
}

/** The name of a declaration if it has one, else the declaration itself. */
function declarationName(decl: any | undefined): any {
  return decl?.name ?? decl;
}

/** A named type the assembly refers to, and the syntax that refers to it (for the location of a diagnostic). */
interface TypeReferenceSite {
  readonly fqn: string;
  readonly node: any;
}

/** Add the named types in a type reference (in collections and unions too) to `refs`, all at `node`. */
function collectNamedTypes(refs: TypeReferenceSite[], type: spec.TypeReference | undefined, node: any): void {
  if (type == null) {
    return;
  }
  if (spec.isNamedTypeReference(type)) {
    refs.push({ fqn: type.fqn, node });
  } else if (spec.isCollectionTypeReference(type)) {
    collectNamedTypes(refs, type.collection.elementtype, node);
  } else if (spec.isUnionTypeReference(type)) {
    for (const t of type.union.types) {
      collectNamedTypes(refs, t, node);
    }
  }
}

/** The types a class or interface declaration refers to: its base class, its initializer's parameters, its interfaces. */
function declarationReferences(
  type: spec.ClassType | spec.InterfaceType,
  bindings: ValidatorBindings,
): TypeReferenceSite[] {
  const SyntaxKind = bindings.syntaxKind;
  const refs: TypeReferenceSite[] = [];
  const decl = bindings.nodeOf(type);
  const clause = (token: number) => (decl?.heritageClauses ?? []).find((hc: any) => hc.token === token);
  if (spec.isClassType(type)) {
    if (type.base) {
      refs.push({ fqn: type.base, node: clause(SyntaxKind.ExtendsKeyword)?.types[0] });
    }
    for (const param of type.initializer?.parameters ?? []) {
      collectNamedTypes(refs, param.type, bindings.nodeOf(param)?.type);
    }
  }
  // The `extends` clause of an interface, the `implements` clause of a class; each reference points at its type
  // there, found by name (or the only one).
  const heritage = clause(spec.isInterfaceType(type) ? SyntaxKind.ExtendsKeyword : SyntaxKind.ImplementsKeyword);
  for (const iface of type.interfaces ?? []) {
    const shortName = iface.split('.').pop();
    const node =
      heritage?.types.find((t: any) => heritageTypeName(t, SyntaxKind) === shortName) ??
      (type.interfaces?.length === 1 ? heritage?.types[0] : undefined);
    refs.push({ fqn: iface, node });
  }
  return refs;
}

/** The name a type of a heritage clause is written with (`IFoo`, or `IFoo` of `ns.IFoo`). */
function heritageTypeName(typeNode: any, SyntaxKind: any): string | undefined {
  const expression = typeNode.expression;
  if (expression?.kind === SyntaxKind.Identifier) {
    return expression.text;
  }
  if (expression?.kind === SyntaxKind.PropertyAccessExpression) {
    return expression.name.text;
  }
  return undefined;
}
