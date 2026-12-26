// install adds the guard to OCB-generated settings without changing the admitted
// dependency graph. Fail closed if an OCB upgrade changes either integration hook.
package main

import (
	"bytes"
	"fmt"
	"go/ast"
	"go/format"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
)

const wiring = `package main
import "go.opentelemetry.io/collector/otelcol"
func clicksecGuardFactories(next func() (otelcol.Factories, error)) func() (otelcol.Factories, error) {
 return func() (otelcol.Factories, error) {
  factories, err := next()
  if err != nil { return factories, err }
  factory := NewFactory()
  factories.Extensions[factory.Type()] = factory
  factories.ExtensionModules[factory.Type()] = "github.com/hyperdxio/hyperdx/packages/otel-collector/extension/clicksecguard v0.0.0"
  return factories, nil
 }
}
func clicksecGuardConfigProvider(settings otelcol.ConfigProviderSettings) otelcol.ConfigProviderSettings {
 settings.ResolverSettings.ConverterFactories = append(settings.ResolverSettings.ConverterFactories, NewConverterFactory())
 return settings
}
`

func isSelector(expression ast.Expr, pkg, name string) bool {
	selector, ok := expression.(*ast.SelectorExpr)
	if !ok || selector.Sel.Name != name {
		return false
	}
	identifier, ok := selector.X.(*ast.Ident)
	return ok && identifier.Name == pkg
}

func singleAssignment(statement ast.Stmt) (*ast.AssignStmt, *ast.Ident, ast.Expr, bool) {
	assignment, ok := statement.(*ast.AssignStmt)
	if !ok || assignment.Tok != token.DEFINE || len(assignment.Lhs) != 1 || len(assignment.Rhs) != 1 {
		return nil, nil, nil, false
	}
	name, ok := assignment.Lhs[0].(*ast.Ident)
	return assignment, name, assignment.Rhs[0], ok
}

func validatePinnedMain(mainBody *ast.BlockStmt, collectorSettings *ast.CompositeLit) (string, error) {
	// OCB 0.167.0 emits exactly: BuildInfo declaration, CollectorSettings
	// declaration, then `if err := run(settings); err != nil { os.Exit(1) }`.
	// Pin that launch path so a second launcher cannot bypass the wrapped value.
	if len(mainBody.List) != 3 {
		return "", fmt.Errorf("OCB guard main launch path changed")
	}
	_, infoName, infoValue, ok := singleAssignment(mainBody.List[0])
	infoLiteral, infoOK := infoValue.(*ast.CompositeLit)
	if !ok || infoName.Name != "info" || !infoOK || !isSelector(infoLiteral.Type, "component", "BuildInfo") {
		return "", fmt.Errorf("OCB guard build-info hook changed")
	}
	_, settingsName, settingsValue, ok := singleAssignment(mainBody.List[1])
	if !ok || settingsValue != collectorSettings {
		return "", fmt.Errorf("OCB guard settings hook changed")
	}
	launch, ok := mainBody.List[2].(*ast.IfStmt)
	if !ok || launch.Else != nil || len(launch.Body.List) != 1 {
		return "", fmt.Errorf("OCB guard launch hook changed")
	}
	init, errName, initValue, ok := singleAssignment(launch.Init)
	call, callOK := initValue.(*ast.CallExpr)
	if !ok || init == nil || errName.Name != "err" || !callOK || len(call.Args) != 1 {
		return "", fmt.Errorf("OCB guard run hook changed")
	}
	run, runOK := call.Fun.(*ast.Ident)
	argument, argumentOK := call.Args[0].(*ast.Ident)
	if !runOK || run.Name != "run" || !argumentOK || argument.Name != settingsName.Name {
		return "", fmt.Errorf("OCB guard run hook changed")
	}
	condition, ok := launch.Cond.(*ast.BinaryExpr)
	if !ok {
		return "", fmt.Errorf("OCB guard launch condition changed")
	}
	conditionError, leftOK := condition.X.(*ast.Ident)
	conditionNil, rightOK := condition.Y.(*ast.Ident)
	if condition.Op != token.NEQ || !leftOK || conditionError.Name != errName.Name || !rightOK || conditionNil.Name != "nil" {
		return "", fmt.Errorf("OCB guard launch condition changed")
	}
	exitStatement, ok := launch.Body.List[0].(*ast.ExprStmt)
	if !ok {
		return "", fmt.Errorf("OCB guard exit hook changed")
	}
	exitCall, callOK := exitStatement.X.(*ast.CallExpr)
	if !callOK || len(exitCall.Args) != 1 {
		return "", fmt.Errorf("OCB guard exit hook changed")
	}
	exitCode, codeOK := exitCall.Args[0].(*ast.BasicLit)
	if !isSelector(exitCall.Fun, "os", "Exit") || !codeOK || exitCode.Kind != token.INT || exitCode.Value != "1" {
		return "", fmt.Errorf("OCB guard exit hook changed")
	}
	return settingsName.Name, nil
}

func install(source, output string) error {
	path := filepath.Join(output, "main.go")
	fset := token.NewFileSet()
	file, err := parser.ParseFile(fset, path, nil, parser.ParseComments)
	if err != nil {
		return err
	}
	var mainBody *ast.BlockStmt
	mainFunctions := 0
	for _, declaration := range file.Decls {
		function, ok := declaration.(*ast.FuncDecl)
		if !ok || function.Recv != nil || function.Name.Name != "main" {
			continue
		}
		mainFunctions++
		mainBody = function.Body
	}
	if mainFunctions != 1 || mainBody == nil {
		return fmt.Errorf("OCB guard main hook changed")
	}
	settingsLiterals := []*ast.CompositeLit{}
	ast.Inspect(file, func(node ast.Node) bool {
		literal, ok := node.(*ast.CompositeLit)
		if ok && isSelector(literal.Type, "otelcol", "CollectorSettings") {
			settingsLiterals = append(settingsLiterals, literal)
		}
		return true
	})
	if len(settingsLiterals) != 1 {
		return fmt.Errorf("OCB guard requires exactly one CollectorSettings literal")
	}
	if _, err = validatePinnedMain(mainBody, settingsLiterals[0]); err != nil {
		return err
	}
	counts := map[string]int{"CollectorSettings": 1}
	for _, element := range settingsLiterals[0].Elts {
		field, ok := element.(*ast.KeyValueExpr)
		if !ok {
			continue
		}
		key, ok := field.Key.(*ast.Ident)
		if !ok {
			continue
		}
		wrapper := map[string]string{"Factories": "clicksecGuardFactories", "ConfigProviderSettings": "clicksecGuardConfigProvider"}[key.Name]
		if wrapper != "" {
			counts[key.Name]++
			field.Value = &ast.CallExpr{Fun: ast.NewIdent(wrapper), Args: []ast.Expr{field.Value}}
		}
	}
	if counts["Factories"] != 1 || counts["ConfigProviderSettings"] != 1 {
		return fmt.Errorf("OCB guard hooks changed: %v", counts)
	}
	var rendered bytes.Buffer
	if err = format.Node(&rendered, fset, file); err != nil {
		return err
	}
	for _, name := range []string{"guard.go", "guard_test.go", "resolver_test.go"} {
		data, err := os.ReadFile(filepath.Join(source, name))
		if err != nil {
			return err
		}
		data = bytes.Replace(data, []byte("package clicksecguard"), []byte("package main"), 1)
		if err = os.WriteFile(filepath.Join(output, "clicksec_"+name), data, 0600); err != nil {
			return err
		}
	}
	if err = os.WriteFile(filepath.Join(output, "clicksec_guard_wiring.go"), []byte(wiring), 0600); err != nil {
		return err
	}
	return os.WriteFile(path, rendered.Bytes(), 0600)
}
func main() {
	if len(os.Args) != 3 {
		fmt.Fprintln(os.Stderr, "usage: install SOURCE OUTPUT")
		os.Exit(2)
	}
	if err := install(os.Args[1], os.Args[2]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
